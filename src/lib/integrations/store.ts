// Encrypted, tenant-scoped connection storage and durable action ledger.
// Provider authentication is stored separately from tenant identity: the
// encrypted payload carries a tenant/provider binding, and the provider's own
// account_id is recorded separately and is uniquely owned by one tenant.
import { encryptPII, decryptPII } from '../crypto';
import { ACTION_LEASE_SECONDS, recordExternalAttempt } from './attempts';
import { IntegrationError, type IntegrationProviderId } from './types';

export interface IntegrationStoreEnv {
  DB: D1Database;
  CONTACT_ENC_KEY: string;
}

export interface StoredConnection {
  tenant_slug: string;
  provider: string;
  account_id: string | null;
  account_label: string | null;
  auth_kind: string;
  config_json: string;
  secret_enc: string | null;
  scopes_json: string;
  state: 'configured' | 'verified' | 'disabled';
  revision: string;
  verified_at: number | null;
  updated_at: number;
}

export interface SaveConnectionInput {
  provider: IntegrationProviderId;
  accountId: string | null;
  accountLabel: string | null;
  authKind: string;
  config: Record<string, unknown>;
  credentials?: Record<string, unknown>;
  scopes: readonly string[];
}

export interface IntegrationActionRecord {
  tenant_slug: string;
  provider: string;
  operation: string;
  idempotency_key: string;
  connection_revision: string;
  request_hash: string;
  state: 'pending' | 'confirmed' | 'failed' | 'uncertain' | 'cancelled' | 'refunded';
  external_id: string | null;
  error_code: string | null;
  attempt_count: number;
  last_attempt_at: number | null;
  lease_expires_at: number | null;
  finalized_at: number | null;
  resolved_by: string | null;
  resolution_evidence: string | null;
  created_at: number;
  updated_at: number;
}

const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const PROVIDER = /^[a-z][a-z0-9_]{1,40}$/u;
const OPERATION = /^[a-z][a-z0-9_.]{1,79}$/u;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{8,128}$/u;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function encryptKey(env: IntegrationStoreEnv): string {
  const key = typeof env.CONTACT_ENC_KEY === 'string' ? env.CONTACT_ENC_KEY.trim() : '';
  if (!key) throw new IntegrationError('encryption_key_unavailable', 503);
  return key;
}

function isUniqueAccountConflict(error: unknown): boolean {
  return /UNIQUE constraint failed: integration_connections\.provider, integration_connections\.account_id/u
    .test(String((error as { message?: unknown })?.message ?? error));
}

export async function getConnection(
  env: IntegrationStoreEnv, slug: string, provider: IntegrationProviderId | string,
): Promise<StoredConnection | null> {
  if (!SLUG.test(slug) || !PROVIDER.test(provider)) return null;
  return env.DB.prepare(
    "SELECT * FROM integration_connections WHERE tenant_slug=? AND provider=? AND state<>'disabled'",
  ).bind(slug, provider).first<StoredConnection>();
}

export async function loadCredentials(
  env: IntegrationStoreEnv, row: StoredConnection,
): Promise<Record<string, unknown>> {
  if (!row.secret_enc) throw new IntegrationError('credentials_missing', 409);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await decryptPII(row.secret_enc, { CONTACT_ENC_KEY: encryptKey(env) }));
  } catch {
    throw new IntegrationError('credentials_invalid', 409);
  }
  if (!isRecord(parsed) || parsed.v !== 1 || parsed.tenant !== row.tenant_slug || parsed.provider !== row.provider) {
    throw new IntegrationError('credential_scope_mismatch', 409);
  }
  if (!isRecord(parsed.credentials)) throw new IntegrationError('credentials_invalid', 409);
  return parsed.credentials;
}

async function encryptCredentials(
  env: IntegrationStoreEnv, slug: string, provider: string, credentials: Record<string, unknown>,
): Promise<string> {
  const payload = JSON.stringify({ v: 1, tenant: slug, provider, credentials });
  return encryptPII(payload, { CONTACT_ENC_KEY: encryptKey(env) });
}

function stripCachedTokens(credentials: Record<string, unknown>, authKind: string): Record<string, unknown> {
  const copy = { ...credentials };
  // Only OAuth refresh connections cache short-lived access tokens. Other auth
  // kinds (for example Instagram page tokens) may legitimately use the same key
  // as their durable credential and must keep it.
  if (authKind !== 'oauth2_refresh') return copy;
  delete copy.access_token;
  delete copy.expires_at;
  delete copy.granted_scopes;
  return copy;
}

export async function saveConnection(
  env: IntegrationStoreEnv, slug: string, input: SaveConnectionInput,
): Promise<StoredConnection> {
  if (!SLUG.test(slug)) throw new IntegrationError('invalid_tenant', 400);
  if (!PROVIDER.test(input.provider)) throw new IntegrationError('invalid_provider', 400);
  if (!Array.isArray(input.scopes) || input.scopes.some(scope => typeof scope !== 'string' || !scope || scope.length > 300)) {
    throw new IntegrationError('invalid_scopes', 400);
  }
  const scopes = [...new Set(input.scopes)];
  if (!scopes.length) throw new IntegrationError('scopes_required', 400);
  if (!isRecord(input.config) || JSON.stringify(input.config).length > 8192) {
    throw new IntegrationError('invalid_config', 400);
  }
  if (input.credentials !== undefined && !isRecord(input.credentials)) {
    throw new IntegrationError('invalid_credentials', 400);
  }

  const existing = await env.DB.prepare(
    'SELECT * FROM integration_connections WHERE tenant_slug=? AND provider=?',
  ).bind(slug, input.provider).first<StoredConnection>();
  let credentials: Record<string, unknown> | null = null;
  if (input.credentials !== undefined) {
    credentials = stripCachedTokens(input.credentials, input.authKind);
  } else if (existing && existing.state !== 'disabled' && existing.secret_enc) {
    if (existing.auth_kind !== input.authKind) throw new IntegrationError('credentials_required', 400);
    credentials = stripCachedTokens(await loadCredentials(env, existing), existing.auth_kind);
  }
  const secretEnc = credentials ? await encryptCredentials(env, slug, input.provider, credentials) : null;
  const revision = crypto.randomUUID();
  try {
    await env.DB.prepare(`INSERT INTO integration_connections(
      tenant_slug,provider,account_id,account_label,auth_kind,config_json,secret_enc,scopes_json,state,revision,verified_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,'configured',?,NULL,unixepoch())
    ON CONFLICT(tenant_slug,provider) DO UPDATE SET
      account_id=excluded.account_id, account_label=excluded.account_label, auth_kind=excluded.auth_kind,
      config_json=excluded.config_json,
      secret_enc=excluded.secret_enc,
      scopes_json=excluded.scopes_json, state='configured', revision=excluded.revision,
      verified_at=NULL, updated_at=unixepoch()`)
      .bind(
        slug, input.provider, input.accountId, input.accountLabel, input.authKind,
        JSON.stringify(input.config), secretEnc, JSON.stringify(scopes), revision,
      ).run();
  } catch (error) {
    if (isUniqueAccountConflict(error)) throw new IntegrationError('provider_account_already_connected', 409);
    throw error;
  }
  const saved = await getConnection(env, slug, input.provider);
  if (!saved || saved.revision !== revision) throw new IntegrationError('connection_save_failed', 503);
  return saved;
}

export async function disconnectConnection(
  env: IntegrationStoreEnv, slug: string, provider: IntegrationProviderId | string,
): Promise<boolean> {
  if (!SLUG.test(slug) || !PROVIDER.test(provider)) return false;
  const result = await env.DB.prepare(`UPDATE integration_connections
    SET state='disabled', secret_enc=NULL, account_id=NULL, account_label=NULL, revision=?,
        verified_at=NULL, updated_at=unixepoch()
    WHERE tenant_slug=? AND provider=? AND state<>'disabled'`)
    .bind(crypto.randomUUID(), slug, provider).run();
  return result.meta.changes > 0;
}

export async function markConnectionVerified(
  env: IntegrationStoreEnv, slug: string, provider: IntegrationProviderId | string, revision: string,
  accountId?: string | null, accountLabel?: string | null,
): Promise<boolean> {
  try {
    const result = await env.DB.prepare(`UPDATE integration_connections
      SET state='verified', verified_at=unixepoch(), updated_at=unixepoch(),
          account_id=COALESCE(?, account_id), account_label=COALESCE(?, account_label)
      WHERE tenant_slug=? AND provider=? AND revision=? AND state<>'disabled'`)
      .bind(accountId ?? null, accountLabel ?? null, slug, provider, revision).run();
    return result.meta.changes === 1;
  } catch (error) {
    if (isUniqueAccountConflict(error)) throw new IntegrationError('provider_account_already_connected', 409);
    throw error;
  }
}

/** CAS update for cached access tokens; a rotated/replaced connection is never resurrected. */
export async function updateConnectionSecret(
  env: IntegrationStoreEnv, row: StoredConnection, credentials: Record<string, unknown>,
): Promise<void> {
  if (!row.secret_enc) throw new IntegrationError('credentials_missing', 409);
  if (!isRecord(credentials)) throw new IntegrationError('invalid_credentials', 400);
  const encrypted = await encryptCredentials(env, row.tenant_slug, row.provider, credentials);
  const result = await env.DB.prepare(`UPDATE integration_connections SET secret_enc=?, updated_at=unixepoch()
    WHERE tenant_slug=? AND provider=? AND revision=? AND secret_enc=? AND state<>'disabled'`)
    .bind(encrypted, row.tenant_slug, row.provider, row.revision, row.secret_enc).run();
  if (result.meta.changes !== 1) throw new IntegrationError('connection_changed', 409);
}

export async function getIntegrationAction(
  env: IntegrationStoreEnv, slug: string, provider: string, idempotencyKey: string,
): Promise<IntegrationActionRecord | null> {
  if (!SLUG.test(slug) || !PROVIDER.test(provider) || !IDEMPOTENCY_KEY.test(idempotencyKey)) return null;
  return env.DB.prepare(
    'SELECT * FROM integration_actions WHERE tenant_slug=? AND provider=? AND idempotency_key=?',
  ).bind(slug, provider, idempotencyKey).first<IntegrationActionRecord>();
}

export async function claimIntegrationAction(
  env: IntegrationStoreEnv,
  input: {
    tenantSlug: string; provider: string; operation: string; idempotencyKey: string;
    connectionRevision: string; requestHash: string;
  },
): Promise<{ record: IntegrationActionRecord; replayed: boolean; retried?: boolean }> {
  const { tenantSlug: slug, provider, operation, idempotencyKey, connectionRevision, requestHash } = input;
  if (!SLUG.test(slug) || !PROVIDER.test(provider) || !OPERATION.test(operation) || !IDEMPOTENCY_KEY.test(idempotencyKey)
      || typeof connectionRevision !== 'string' || !connectionRevision || connectionRevision.length > 100
      || !/^[a-f0-9]{64}$/u.test(requestHash)) {
    throw new IntegrationError('invalid_action_claim', 400);
  }
  const existing = await getIntegrationAction(env, slug, provider, idempotencyKey);
  if (existing) return existingAction(env, existing, input);
  const now = Math.floor(Date.now() / 1000);
  // The claim (with its lease) is committed before the adapter sends anything.
  const inserted = await env.DB.prepare(`INSERT OR IGNORE INTO integration_actions(
    tenant_slug,provider,operation,idempotency_key,connection_revision,request_hash,state,
    attempt_count,last_attempt_at,lease_expires_at,updated_at
  ) VALUES(?,?,?,?,?,?,'pending',1,?,?,?)`)
    .bind(slug, provider, operation, idempotencyKey, connectionRevision, requestHash,
      now, now + ACTION_LEASE_SECONDS, now).run();
  const record = await getIntegrationAction(env, slug, provider, idempotencyKey);
  if (!record) throw new IntegrationError('action_claim_failed', 503);
  if (inserted.meta.changes === 1) {
    await recordExternalAttempt(env, {
      tenantSlug: slug, source: 'integration', provider, key: idempotencyKey, state: 'requested',
    });
    return { record, replayed: false };
  }
  return existingAction(env, record, input);
}

async function existingAction(
  env: IntegrationStoreEnv,
  existing: IntegrationActionRecord,
  input: { tenantSlug: string; provider: string; operation: string; idempotencyKey: string; connectionRevision: string; requestHash: string },
): Promise<{ record: IntegrationActionRecord; replayed: boolean; retried?: boolean }> {
  if (existing.operation !== input.operation || existing.request_hash !== input.requestHash) {
    throw new IntegrationError('idempotency_conflict', 409);
  }
  if (existing.connection_revision !== input.connectionRevision) {
    throw new IntegrationError('action_connection_changed', 409);
  }
  if (existing.state === 'failed') {
    const now = Math.floor(Date.now() / 1000);
    const reopened = await env.DB.prepare(`UPDATE integration_actions
      SET state='pending', error_code=NULL, external_id=NULL, updated_at=?,
          attempt_count=attempt_count+1, last_attempt_at=?, lease_expires_at=?
      WHERE tenant_slug=? AND provider=? AND idempotency_key=? AND state='failed'`)
      .bind(now, now, now + ACTION_LEASE_SECONDS, input.tenantSlug, input.provider, input.idempotencyKey).run();
    const record = await getIntegrationAction(env, input.tenantSlug, input.provider, input.idempotencyKey);
    if (!record) throw new IntegrationError('action_claim_failed', 503);
    if (reopened.meta.changes === 1) {
      await recordExternalAttempt(env, {
        tenantSlug: input.tenantSlug, source: 'integration', provider: input.provider,
        key: input.idempotencyKey, state: 'requested', evidence: 'retry after a definite provider failure',
      });
    }
    return { record, replayed: false, retried: reopened.meta.changes === 1 };
  }
  // A claim whose lease expired belongs to an interrupted worker. It is
  // settled as uncertain (never replayed) before the caller sees it.
  if (existing.state === 'pending' && existing.lease_expires_at !== null
      && existing.lease_expires_at <= Math.floor(Date.now() / 1000)) {
    const now = Math.floor(Date.now() / 1000);
    const changed = await env.DB.prepare(`UPDATE integration_actions
      SET state='uncertain',error_code='lease_expired',lease_expires_at=NULL,updated_at=?
      WHERE tenant_slug=? AND provider=? AND idempotency_key=?
        AND state='pending' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?`)
      .bind(now, input.tenantSlug, input.provider, input.idempotencyKey, now).run();
    if (changed.meta.changes === 1) {
      await recordExternalAttempt(env, {
        tenantSlug: input.tenantSlug, source: 'integration', provider: input.provider,
        key: input.idempotencyKey, state: 'uncertain', errorCode: 'lease_expired',
        evidence: 'worker claim expired without a recorded provider outcome; no automatic replay',
      });
      const recovered = await getIntegrationAction(env, input.tenantSlug, input.provider, input.idempotencyKey);
      if (recovered) return { record: recovered, replayed: true };
    }
    // A concurrent recovery may have settled it between our read and CAS.
    const current = await getIntegrationAction(env, input.tenantSlug, input.provider, input.idempotencyKey);
    if (current) return { record: current, replayed: true };
  }
  return { record: existing, replayed: true };
}

export async function completeIntegrationAction(
  env: IntegrationStoreEnv,
  input: {
    tenantSlug: string; provider: string; idempotencyKey: string; connectionRevision: string;
    state: 'confirmed' | 'failed' | 'uncertain'; externalId?: string | null; errorCode?: string | null;
  },
): Promise<IntegrationActionRecord> {
  const { tenantSlug: slug, provider, idempotencyKey, connectionRevision, state } = input;
  const externalId = input.externalId ?? null;
  const errorCode = input.errorCode ? String(input.errorCode).slice(0, 120) : null;
  if (externalId !== null && (typeof externalId !== 'string' || externalId.length > 200)) {
    throw new IntegrationError('invalid_external_id', 400);
  }
  const result = await env.DB.prepare(`UPDATE integration_actions
    SET state=?, external_id=?, error_code=?, updated_at=unixepoch(), lease_expires_at=NULL,
        finalized_at=CASE WHEN ? IN ('confirmed','failed') THEN unixepoch() ELSE finalized_at END
    WHERE tenant_slug=? AND provider=? AND idempotency_key=? AND connection_revision=? AND state='pending'`)
    .bind(state, externalId, errorCode, state, slug, provider, idempotencyKey, connectionRevision).run();
  const record = await getIntegrationAction(env, slug, provider, idempotencyKey);
  if (!record) throw new IntegrationError('action_not_found', 404);
  if (result.meta.changes === 1) {
    await recordExternalAttempt(env, {
      tenantSlug: slug, source: 'integration', provider, key: idempotencyKey,
      state, providerRef: externalId, errorCode,
    });
    return record;
  }
  if (record.state === state && record.external_id === externalId) return record;
  throw new IntegrationError('action_state_conflict', 409);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record).sort().filter(key => record[key] !== undefined).map(key => [key, canonical(record[key])]),
    );
  }
  return value;
}

export async function integrationRequestHash(value: unknown): Promise<string> {
  const text = JSON.stringify(canonical(value)) ?? String(value);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
