// Composio adapter: platform API key stays in Worker env; per-tenant connected
// account id lives in the connection row. Every tool execution is claimed in
// the durable action ledger before contacting Composio.
import { providerJson } from '../http';
import {
  claimIntegrationAction, completeIntegrationAction, integrationRequestHash,
  type StoredConnection,
} from '../store';
import { IntegrationError } from '../types';
import { getIntegrationProvider, operationDefinition } from '../registry';
import {
  assertOperationAccess, isRecord, rejectUnknownKeys, safeId, sanitizeText, validateParameters,
} from './util';
import type { AdapterEnv, AdapterExecuteResult, PreparedConnection, TenantAdapter, VerifyResult } from './types';

const BASE = 'https://backend.composio.dev/api/v3';
const SCOPES = getIntegrationProvider('composio')!.scopes;
const ACCOUNT_ID = /^[A-Za-z0-9_-]{3,100}$/u;
const USER_ID = /^[A-Za-z0-9_.:-]{1,100}$/u;
const TOOL_SLUG = /^[A-Za-z][A-Za-z0-9_]{1,99}$/u;
const IDEMPOTENCY = /^[A-Za-z0-9_.:-]{8,128}$/u;
const ERROR_CODE = /^[a-z_]{1,60}$/u;

interface ComposioConfig { connected_account_id: string; user_id?: string }

function parseConfig(row: { config_json: string }): ComposioConfig {
  let parsed: unknown;
  try { parsed = JSON.parse(row.config_json); } catch { throw new IntegrationError('composio_config_invalid', 409); }
  if (!isRecord(parsed) || typeof parsed.connected_account_id !== 'string' || !ACCOUNT_ID.test(parsed.connected_account_id)) {
    throw new IntegrationError('composio_config_invalid', 409);
  }
  if (parsed.user_id !== undefined && (typeof parsed.user_id !== 'string' || !USER_ID.test(parsed.user_id))) {
    throw new IntegrationError('composio_config_invalid', 409);
  }
  return {
    connected_account_id: parsed.connected_account_id,
    ...(typeof parsed.user_id === 'string' ? {user_id: parsed.user_id} : {}),
  };
}

function requireApiKey(env: AdapterEnv): string {
  const key = env.COMPOSIO_API_KEY;
  if (typeof key !== 'string' || key.length < 8 || key.length > 512 || /[\s\x00-\x1f\x7f]/u.test(key)) {
    throw new IntegrationError('composio_not_configured', 409);
  }
  return key;
}

function allowedTools(env: AdapterEnv): string[] {
  if (typeof env.COMPOSIO_ALLOWED_TOOLS !== 'string') return [];
  return env.COMPOSIO_ALLOWED_TOOLS.split(',').map(item => item.trim()).filter(item => TOOL_SLUG.test(item));
}

function safeArguments(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new IntegrationError('invalid_parameters', 400);
  const serialized = JSON.stringify(value);
  if (serialized.length > 16384) throw new IntegrationError('invalid_parameters', 400);
  const inspect = (item: unknown, depth: number): void => {
    if (depth > 8) throw new IntegrationError('invalid_parameters', 400);
    if (Array.isArray(item)) { for (const entry of item) inspect(entry, depth + 1); return; }
    if (item && typeof item === 'object') {
      for (const [key, entry] of Object.entries(item as Record<string, unknown>)) {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new IntegrationError('invalid_parameters', 400);
        inspect(entry, depth + 1);
      }
      return;
    }
    if (item !== null && !['string', 'number', 'boolean'].includes(typeof item)) {
      throw new IntegrationError('invalid_parameters', 400);
    }
  };
  inspect(value, 0);
  return JSON.parse(serialized) as Record<string, unknown>;
}

function safeErrorCode(error: unknown): string {
  if (error instanceof IntegrationError && ERROR_CODE.test(error.code)) return error.code;
  return 'provider_network';
}

function ambiguousError(code: string): boolean {
  return !['provider_auth_rejected', 'provider_rejected', 'provider_rate_limited'].includes(code);
}

export const composioAdapter: TenantAdapter = {
  provider: 'composio',

  async prepare(_env, rawConfig, rawCredentials, existing): Promise<PreparedConnection> {
    rejectUnknownKeys(rawConfig, ['connected_account_id', 'user_id']);
    const connectedAccountId = safeId(rawConfig.connected_account_id, ACCOUNT_ID);
    const config: Record<string, unknown> = {connected_account_id: connectedAccountId};
    if (rawConfig.user_id !== undefined) config.user_id = safeId(rawConfig.user_id, USER_ID);
    let credentials: Record<string, unknown> | undefined;
    if (rawCredentials === undefined) {
      // Composio authentication lives in the platform env and the connected
      // account id; on first save there is no tenant-held credential to send.
      if (existing && existing.state !== 'disabled' && existing.secret_enc) {
        credentials = undefined;
      } else {
        credentials = {};
      }
    } else {
      if (!isRecord(rawCredentials)) throw new IntegrationError('invalid_credentials', 400);
      // Platform API key belongs in the Worker secret COMPOSIO_API_KEY, never here.
      rejectUnknownKeys(rawCredentials, []);
      credentials = {};
    }
    return {
      authKind: 'connected_account',
      config,
      ...(credentials ? {credentials} : {}),
      accountId: connectedAccountId,
      accountLabel: null,
      scopes: SCOPES,
    };
  },

  async verify(env, row, fetcher): Promise<VerifyResult> {
    const key = requireApiKey(env);
    const config = parseConfig(row);
    const payload = await providerJson<unknown>(`${BASE}/connected_accounts/${encodeURIComponent(config.connected_account_id)}`, {
      headers: {'x-api-key': key},
      retry: 'read_safe',
      fetcher,
    });
    if (!isRecord(payload) || payload.id !== config.connected_account_id || payload.status !== 'ACTIVE') {
      throw new IntegrationError('composio_account_not_active', 409);
    }
    const toolkit = isRecord(payload.toolkit) && typeof payload.toolkit.slug === 'string'
      && /^[A-Za-z0-9_-]{1,64}$/u.test(payload.toolkit.slug) ? payload.toolkit.slug : null;
    return {
      accountId: config.connected_account_id,
      accountLabel: row.account_label ?? (toolkit ? `Composio ${toolkit}` : 'Composio account'),
    };
  },

  async execute(env, row, operation, params, context): Promise<AdapterExecuteResult> {
    const definition = operationDefinition('composio', operation);
    if (!definition || operation !== 'tool.execute') throw new IntegrationError('unsupported_operation', 400);
    validateParameters(operation, params, definition.parameters);
    assertOperationAccess('composio', row, operation, 'write');
    const key = requireApiKey(env);
    const toolSlug = safeId(params.tool_slug, TOOL_SLUG, 'invalid_parameters');
    if (!allowedTools(env).includes(toolSlug)) throw new IntegrationError('tool_not_allowlisted', 403);
    const idempotencyKey = context?.idempotencyKey ?? (typeof params.idempotency_key === 'string' ? params.idempotency_key : undefined);
    if (!idempotencyKey || !IDEMPOTENCY.test(idempotencyKey)) {
      throw new IntegrationError('idempotency_key_required', 400);
    }
    const config = parseConfig(row);
    const args = safeArguments(params.arguments);
    const body: Record<string, unknown> = {
      connected_account_id: config.connected_account_id,
      ...(config.user_id ? {user_id: config.user_id} : {}),
      arguments: args,
    };
    const requestHash = await integrationRequestHash({tool_slug: toolSlug, ...body});
    const claimed = await claimIntegrationAction(env, {
      tenantSlug: row.tenant_slug, provider: 'composio', operation, idempotencyKey,
      connectionRevision: row.revision, requestHash,
    });
    if (claimed.replayed) {
      if (claimed.record.state === 'confirmed') {
        return {status: 'confirmed', externalId: claimed.record.external_id, replayed: true};
      }
      return {
        status: 'uncertain',
        errorCode: claimed.record.state === 'pending' ? 'reconciliation_required'
          : (claimed.record.error_code ?? 'provider_outcome_uncertain'),
        retryable: false,
        replayed: true,
      };
    }

    try {
      const payload = await providerJson<unknown>(`${BASE}/tools/execute/${encodeURIComponent(toolSlug)}`, {
        method: 'POST',
        headers: {'x-api-key': key, 'Content-Type': 'application/json'},
        body: JSON.stringify(body),
        retry: 'no_auto_retry',
        timeoutMs: 15000,
        fetcher: context?.fetcher,
      });
      if (!isRecord(payload)) {
        await completeIntegrationAction(env, {
          tenantSlug: row.tenant_slug, provider: 'composio', idempotencyKey,
          connectionRevision: row.revision, state: 'uncertain', errorCode: 'provider_invalid_response',
        });
        return {status: 'uncertain', errorCode: 'provider_outcome_uncertain', retryable: false};
      }
      const logId = typeof payload.log_id === 'string' && payload.log_id.length >= 1 && payload.log_id.length <= 200
        ? payload.log_id : null;
      if (payload.successful === true && logId) {
        await completeIntegrationAction(env, {
          tenantSlug: row.tenant_slug, provider: 'composio', idempotencyKey,
          connectionRevision: row.revision, state: 'confirmed', externalId: logId,
        });
        return {status: 'confirmed', externalId: logId};
      }
      if (payload.successful === false) {
        await completeIntegrationAction(env, {
          tenantSlug: row.tenant_slug, provider: 'composio', idempotencyKey,
          connectionRevision: row.revision, state: 'failed', errorCode: 'provider_rejected',
        });
        return {status: 'failed', errorCode: 'provider_rejected', retryable: false};
      }
      await completeIntegrationAction(env, {
        tenantSlug: row.tenant_slug, provider: 'composio', idempotencyKey,
        connectionRevision: row.revision, state: 'uncertain', errorCode: 'provider_confirmation_missing',
      });
      return {status: 'uncertain', errorCode: 'provider_outcome_uncertain', retryable: false};
    } catch (error) {
      const code = safeErrorCode(error);
      if (!ambiguousError(code)) {
        await completeIntegrationAction(env, {
          tenantSlug: row.tenant_slug, provider: 'composio', idempotencyKey,
          connectionRevision: row.revision, state: 'failed', errorCode: code,
        });
        return {status: 'failed', errorCode: code, retryable: code === 'provider_rate_limited'};
      }
      await completeIntegrationAction(env, {
        tenantSlug: row.tenant_slug, provider: 'composio', idempotencyKey,
        connectionRevision: row.revision, state: 'uncertain', errorCode: code,
      });
      return {status: 'uncertain', errorCode: 'provider_outcome_uncertain', retryable: false};
    }
  },
};
