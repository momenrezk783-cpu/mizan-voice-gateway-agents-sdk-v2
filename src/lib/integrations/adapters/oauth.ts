// Shared OAuth refresh + encrypted token cache for tenant connections.
import { providerJson } from '../http';
import { getConnection, loadCredentials, updateConnectionSecret, type IntegrationStoreEnv, type StoredConnection } from '../store';
import { IntegrationError, type RetryPolicy } from '../types';
import { isRecord, tokenString } from './util';

export interface OAuthTokenConfig {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  requiredScopes: readonly string[];
  fetcher?: typeof fetch;
  forceRefresh?: boolean;
  validatePayload?: (payload: Record<string, unknown>) => void;
  requireObservedScopes?: boolean;
  headerName?: string;
  headerPrefix?: string;
  retry?: RetryPolicy;
}

function grantedScopesFrom(payload: Record<string, unknown>): string[] | null {
  const scope = payload.scope;
  if (typeof scope === 'string' && scope.trim()) {
    return [...new Set(scope.split(/[\s,]+/u).filter(Boolean))];
  }
  if (Array.isArray(scope) && scope.every(item => typeof item === 'string')) {
    return [...new Set(scope as string[])];
  }
  return null;
}

function validateExpiresIn(value: unknown): number {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && /^\d{2,6}$/u.test(value) ? Number(value) : NaN;
  if (!Number.isFinite(numeric) || numeric < 60 || numeric > 86400) {
    throw new IntegrationError('provider_token_invalid', 409);
  }
  return numeric;
}

async function invalidateCachedToken(env: IntegrationStoreEnv, row: StoredConnection, rejectedToken: string): Promise<void> {
  try {
    // Access-token refresh in this request may have bumped the stored secret and
    // revision, so re-read the current row before a CAS invalidation.
    const latest = await getConnection(env, row.tenant_slug, row.provider);
    if (!latest || !latest.secret_enc || latest.state === 'disabled') return;
    if (row.account_id && latest.account_id !== row.account_id) return;
    const credentials = await loadCredentials(env, latest);
    if (credentials.access_token !== rejectedToken) return;
    const cleaned = { ...credentials };
    delete cleaned.access_token;
    delete cleaned.expires_at;
    delete cleaned.granted_scopes;
    await updateConnectionSecret(env, latest, cleaned);
  } catch {
    // Best-effort invalidation; a replacement connection must never be touched.
  }
}

export async function oauthAccessToken(
  env: IntegrationStoreEnv, row: StoredConnection, config: OAuthTokenConfig,
): Promise<string> {
  const credentials = await loadCredentials(env, row);
  const refreshToken = tokenString(credentials.refresh_token, 8, 4096);
  const cached = credentials.access_token;
  const expiresAt = typeof credentials.expires_at === 'number' ? credentials.expires_at : 0;
  const granted = Array.isArray(credentials.granted_scopes)
    ? credentials.granted_scopes.filter((item): item is string => typeof item === 'string') : null;
  const cachedScopeOk = !granted || config.requiredScopes.every(scope => granted.includes(scope));
  if (!config.forceRefresh && typeof cached === 'string' && cached.length >= 8 && cached.length <= 4096
      && !/[\s\x00-\x1f\x7f]/u.test(cached) && expiresAt > Date.now() + 60000 && cachedScopeOk) {
    return cached;
  }

  const payload = await providerJson<unknown>(config.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: refreshToken,
    }),
    retry: 'no_auto_retry',
    timeoutMs: 8000,
    fetcher: config.fetcher,
  });
  if (!isRecord(payload)) throw new IntegrationError('provider_token_invalid', 409);
  const accessToken = tokenString(payload.access_token, 8, 4096);
  const expiresIn = validateExpiresIn(payload.expires_in);
  if (payload.token_type !== undefined && !/^bearer$/iu.test(String(payload.token_type))) {
    throw new IntegrationError('provider_token_invalid', 409);
  }
  const observedScopes = grantedScopesFrom(payload);
  if (config.requireObservedScopes && !observedScopes) {
    throw new IntegrationError('scope_unverified', 409);
  }
  if (observedScopes && !config.requiredScopes.every(scope => observedScopes.includes(scope))) {
    throw new IntegrationError('insufficient_scope', 409);
  }
  config.validatePayload?.(payload);

  const updated: Record<string, unknown> = {
    ...credentials,
    access_token: accessToken,
    expires_at: Date.now() + expiresIn * 1000,
  };
  if (observedScopes) updated.granted_scopes = observedScopes;
  await updateConnectionSecret(env, row, updated);
  return accessToken;
}

export async function oauthProviderJson<T>(
  env: IntegrationStoreEnv, row: StoredConnection, config: OAuthTokenConfig,
  url: string, init: { method?: string; headers?: Record<string, string>; body?: string | URLSearchParams } = {},
): Promise<T> {
  const token = await oauthAccessToken(env, row, config);
  const headers = new Headers(init.headers);
  headers.set(config.headerName ?? 'Authorization', (config.headerPrefix ?? 'Bearer ') + token);
  try {
    return await providerJson<T>(url, {
      method: init.method ?? 'GET',
      headers,
      body: init.body,
      retry: config.retry ?? 'read_safe',
      fetcher: config.fetcher,
    });
  } catch (error) {
    if (error instanceof IntegrationError && error.code === 'provider_auth_rejected') {
      await invalidateCachedToken(env, row, token);
    }
    throw error;
  }
}
