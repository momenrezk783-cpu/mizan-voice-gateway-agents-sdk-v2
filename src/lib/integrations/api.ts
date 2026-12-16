// Tenant-scoped external integration API.
//
// Mounted by the worker under /api/client/integrations (portal session) and
// /api/admin/tenants/:slug/integrations (platform super_admin). Provider
// credentials are accepted only on write and are never returned; scopes always
// come from the server registry/adapters. Existing providers managed by other
// flows are surfaced read-only and reject mutations here.
import { InputError, readJsonBody } from '../request-validation';
import { disconnectConnection, getConnection, markConnectionVerified, saveConnection } from './store';
import { listIntegrationStatuses, type IntegrationStatusEnv } from './status';
import { getIntegrationProvider, isIntegrationProviderId, operationDefinition } from './registry';
import { getTenantAdapter } from './adapters';
import type { AdapterEnv } from './adapters';
import { IntegrationError, type IntegrationReceipt, type IntegrationStatus } from './types';

export type IntegrationsApiEnv = AdapterEnv & IntegrationStatusEnv;

const CLIENT_BASE = '/api/client/integrations';
const ADMIN_BASE = /^\/api\/admin\/tenants\/([a-z0-9][a-z0-9-]{1,62})(\/integrations(?:\/[a-z0-9_/-]*)?)$/u;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{8,128}$/u;
const LABEL_MAX = 120;
const SAVE_LIMIT = 32 * 1024;
const EXECUTE_LIMIT = 32 * 1024;

const headers = { 'Cache-Control': 'no-store' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers });

type Role = 'super_admin' | 'clinic_admin' | 'employee';

function canManage(role: string): role is 'super_admin' | 'clinic_admin' {
  return role === 'super_admin' || role === 'clinic_admin';
}

function methodNotAllowed(): Response {
  return json({ error: 'method_not_allowed' }, 405);
}

function errorResponse(error: unknown): Response {
  if (error instanceof IntegrationError) {
    return json({ error: error.code, ...(error.retryable ? { retryable: true } : {}) }, error.status);
  }
  if (error instanceof InputError) return json({ error: error.message }, error.status);
  return json({ error: 'integration_request_failed' }, 503);
}

async function tenantActive(env: IntegrationsApiEnv, slug: string): Promise<void> {
  const row = await env.DB.prepare("SELECT 1 AS ok FROM tenants WHERE slug=? AND status<>'suspended'")
    .bind(slug).first<{ ok: number }>();
  if (!row) throw new IntegrationError('tenant_unavailable', 403);
}

function parseLabel(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw new IntegrationError('invalid_input', 400);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > LABEL_MAX || /[\x00-\x1f\x7f]/u.test(trimmed)) throw new IntegrationError('invalid_input', 400);
  return trimmed;
}

async function statusOf(env: IntegrationsApiEnv, slug: string, provider: string): Promise<IntegrationStatus | null> {
  const statuses = await listIntegrationStatuses(env, slug);
  return statuses.find(item => item.provider === provider) ?? null;
}

async function readBody(request: Request, limit: number): Promise<Record<string, unknown>> {
  return readJsonBody(request, limit);
}

function rejectKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new IntegrationError('invalid_input', 400);
}

function requireRecord(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IntegrationError(code, 400);
  return value as Record<string, unknown>;
}

async function handle(request: Request, env: IntegrationsApiEnv, slug: string, role: string, fetcher: typeof fetch): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== CLIENT_BASE && !url.pathname.startsWith(CLIENT_BASE + '/')) return null;
  if (!canManage(role)) return json({ error: 'Forbidden' }, 403);

  const rest = url.pathname.slice(CLIENT_BASE.length).replace(/^\/+|\/+$/gu, '');
  const segments = rest ? rest.split('/') : [];
  if (segments.length > 2) return json({ error: 'not_found' }, 404);
  const provider = segments[0];

  if (!provider) {
    if (request.method !== 'GET') return methodNotAllowed();
    return json({ integrations: await listIntegrationStatuses(env, slug) });
  }
  if (!isIntegrationProviderId(provider)) return json({ error: 'provider_not_found' }, 404);
  const definition = getIntegrationProvider(provider)!;

  const action = segments[1];
  if (action && !['verify', 'execute'].includes(action)) return json({ error: 'not_found' }, 404);

  const writeRequest = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
  if (writeRequest && request.headers.get('Origin') !== url.origin) {
    return json({ error: 'Same-origin request required' }, 403);
  }

  if (!action && request.method === 'GET') {
    const integration = await statusOf(env, slug, provider);
    return integration ? json({ integration }) : json({ error: 'provider_not_found' }, 404);
  }

  if (!action) {
    if (!['PUT', 'DELETE'].includes(request.method)) return methodNotAllowed();
    if (!definition.manageable || definition.storage !== 'integration_connections') {
      return json({ error: 'provider_managed_elsewhere' }, 409);
    }
    await tenantActive(env, slug);

    if (request.method === 'DELETE') {
      const removed = await disconnectConnection(env, slug, provider);
      if (!removed) return json({ error: 'not_connected' }, 404);
      return json({ ok: true, integration: await statusOf(env, slug, provider) });
    }

    const body = await readBody(request, SAVE_LIMIT);
    rejectKeys(body, ['config', 'credentials', 'account_label']);
    const config = body.config === undefined ? {} : requireRecord(body.config, 'invalid_input');
    const credentials = body.credentials === undefined ? undefined : requireRecord(body.credentials, 'invalid_credentials');
    const label = parseLabel(body.account_label);
    const existing = await getConnection(env, slug, provider);
    const adapter = getTenantAdapter(provider);
    const prepared = await adapter.prepare(env, config, credentials, existing);
    const accountLabel = label !== undefined
      ? label
      : prepared.accountLabel ?? existing?.account_label ?? null;
    const saved = await saveConnection(env, slug, {
      provider,
      accountId: prepared.accountId,
      accountLabel,
      authKind: prepared.authKind,
      config: prepared.config,
      ...(prepared.credentials !== undefined ? { credentials: prepared.credentials } : {}),
      scopes: prepared.scopes,
    });
    return json({ ok: true, integration: await statusOf(env, slug, provider), revision: saved.revision });
  }

  if (action === 'verify') {
    if (request.method !== 'POST') return methodNotAllowed();
    if (!definition.manageable || definition.storage !== 'integration_connections') {
      return json({ error: 'provider_managed_elsewhere' }, 409);
    }
    await tenantActive(env, slug);
    const row = await getConnection(env, slug, provider);
    if (!row) return json({ error: 'not_connected' }, 404);
    const verified = await getTenantAdapter(provider).verify(env, row, fetcher);
    const marked = await markConnectionVerified(
      env, slug, provider, row.revision, verified.accountId ?? null, verified.accountLabel ?? null,
    );
    if (!marked) return json({ error: 'connection_changed' }, 409);
    return json({ ok: true, integration: await statusOf(env, slug, provider) });
  }

  // action === 'execute'
  if (request.method !== 'POST') return methodNotAllowed();
  if (!definition.manageable || definition.storage !== 'integration_connections') {
    return json({ error: 'provider_managed_elsewhere' }, 409);
  }
  await tenantActive(env, slug);

  const body = await readBody(request, EXECUTE_LIMIT);
  rejectKeys(body, ['operation', 'parameters']);
  if (typeof body.operation !== 'string' || !body.operation) throw new IntegrationError('unsupported_operation', 400);
  const operation = operationDefinition(provider, body.operation);
  if (!operation) throw new IntegrationError('unsupported_operation', 400);
  const parameters = body.parameters === undefined ? {} : requireRecord(body.parameters, 'invalid_parameters');

  const headerKey = request.headers.get('Idempotency-Key');
  const parameterKey = typeof parameters.idempotency_key === 'string' ? parameters.idempotency_key : undefined;
  const idempotencyKey = headerKey ?? parameterKey;
  if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY.test(idempotencyKey)) {
    throw new IntegrationError('invalid_idempotency_key', 400);
  }
  if (operation.access === 'write' && !idempotencyKey) {
    throw new IntegrationError('idempotency_key_required', 400);
  }

  const row = await getConnection(env, slug, provider);
  if (!row) return json({ error: 'not_connected' }, 404);
  if (row.state !== 'verified') return json({ error: 'connection_not_verified' }, 409);

  const result = await getTenantAdapter(provider).execute(env, row, operation.id, parameters, {
    ...(idempotencyKey ? { idempotencyKey } : {}),
    fetcher,
  });

  const confirmed = result.status === 'confirmed';
  const receipt: IntegrationReceipt | undefined = confirmed
    ? {
      provider,
      operation: operation.id,
      external_id: result.externalId ?? null,
      confirmed: true,
      ...(result.replayed ? { replayed: true } : {}),
    }
    : undefined;
  const payload: Record<string, unknown> = {
    ok: confirmed,
    provider,
    operation: operation.id,
    status: result.status,
    ...(result.data !== undefined ? { data: result.data } : {}),
    ...(receipt ? { receipt } : {}),
    ...(result.errorCode ? { error: { code: result.errorCode, retryable: result.retryable === true } } : {}),
    ...(result.replayed && !receipt ? { replayed: true } : {}),
  };
  const status = confirmed ? 200 : result.status === 'uncertain' ? 502 : result.retryable ? 503 : 409;
  return json(payload, status);
}

/** Portal route function. Returns null when the request is not an integration route. */
export async function integrationsApi(
  request: Request, env: IntegrationsApiEnv, slug: string, role: string,
  fetcher: typeof fetch = fetch,
): Promise<Response | null> {
  try {
    return await handle(request, env, slug, role, fetcher);
  } catch (error) {
    return errorResponse(error);
  }
}

/** Platform admin route function for /api/admin/tenants/:slug/integrations*. */
export async function integrationsAdminApi(
  request: Request, env: IntegrationsApiEnv, role: string,
  fetcher: typeof fetch = fetch,
): Promise<Response | null> {
  const url = new URL(request.url);
  const match = url.pathname.match(ADMIN_BASE);
  if (!match) return null;
  if (role !== 'super_admin') return json({ error: 'Forbidden' }, 403);
  try {
    const tenant = await env.DB.prepare('SELECT 1 AS ok FROM tenants WHERE slug=?').bind(match[1]).first<{ ok: number }>();
    if (!tenant) return json({ error: 'Tenant not found' }, 404);
    const mapped = new URL(request.url);
    mapped.pathname = CLIENT_BASE + match[2].slice('/integrations'.length);
    const mappedRequest = new Request(mapped, request);
    return (await integrationsApi(mappedRequest, env, match[1], role, fetcher)) ?? json({ error: 'Not found' }, 404);
  } catch (error) {
    return errorResponse(error);
  }
}
