// Read-only Instagram adapter for profile and recent media metadata.
import { providerJson } from '../http';
import { loadCredentials, type StoredConnection } from '../store';
import { IntegrationError } from '../types';
import { getIntegrationProvider, operationDefinition } from '../registry';
import {
  assertOperationAccess, boundedInteger, grantAccountId, isRecord, rejectUnknownKeys,
  sanitizeText, secretString, tokenString, validateParameters,
} from './util';
import type { AdapterEnv, AdapterExecuteResult, PreparedConnection, TenantAdapter, VerifyResult } from './types';

const SCOPES = getIntegrationProvider('instagram')!.scopes;
const GRAPH_VERSION = /^v\d{1,2}\.\d$/u;

function graphBase(env: AdapterEnv): string {
  const version = env.META_GRAPH_VERSION && GRAPH_VERSION.test(env.META_GRAPH_VERSION) ? env.META_GRAPH_VERSION : 'v23.0';
  return `https://graph.instagram.com/${version}`;
}

async function tokenOf(env: AdapterEnv, row: StoredConnection): Promise<string> {
  const credentials = await loadCredentials(env, row);
  return tokenString(credentials.access_token, 20, 4096);
}

function instagramUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 300) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ['instagram.com', 'www.instagram.com'].includes(url.hostname) ? value : null;
  } catch {
    return null;
  }
}

function sanitizeAccount(payload: unknown): {id: string; username: string} {
  if (!isRecord(payload) || typeof payload.id !== 'string' || !/^\d{1,64}$/u.test(payload.id)
      || typeof payload.username !== 'string' || !/^[A-Za-z0-9._]{1,64}$/u.test(payload.username)) {
    throw new IntegrationError('provider_invalid_response', 502);
  }
  return {id: payload.id, username: payload.username};
}

async function readAccount(env: AdapterEnv, row: StoredConnection, fetcher?: typeof fetch) {
  const token = await tokenOf(env, row);
  const payload = await providerJson<unknown>(`${graphBase(env)}/me?fields=id,username`, {
    headers: {Authorization: `Bearer ${token}`}, retry: 'read_safe', fetcher,
  });
  return sanitizeAccount(payload);
}

export const instagramAdapter: TenantAdapter = {
  provider: 'instagram',

  async prepare(_env, rawConfig, rawCredentials, existing): Promise<PreparedConnection> {
    rejectUnknownKeys(rawConfig, []);
    let credentials: Record<string, unknown> | undefined;
    if (rawCredentials === undefined) {
      if (!existing || existing.state === 'disabled' || !existing.secret_enc || !existing.account_id) {
        throw new IntegrationError('credentials_required', 400);
      }
    } else {
      if (!isRecord(rawCredentials)) throw new IntegrationError('invalid_credentials', 400);
      rejectUnknownKeys(rawCredentials, ['access_token']);
      credentials = {access_token: secretString(rawCredentials.access_token, 20, 4096)};
    }
    return {
      authKind: 'meta_page_token',
      config: {},
      ...(credentials ? {credentials} : {}),
      accountId: credentials ? await grantAccountId('instagram', String(credentials.access_token)) : existing!.account_id!,
      accountLabel: null,
      scopes: SCOPES,
    };
  },

  async verify(env, row, fetcher): Promise<VerifyResult> {
    const account = await readAccount(env, row, fetcher);
    return {
      accountId: `instagram:${account.id}`,
      accountLabel: row.account_label ?? `@${account.username}`,
    };
  },

  async execute(env, row, operation, params, context): Promise<AdapterExecuteResult> {
    const definition = operationDefinition('instagram', operation);
    if (!definition || definition.access !== 'read') throw new IntegrationError('unsupported_operation', 400);
    validateParameters(operation, params, definition.parameters);
    assertOperationAccess('instagram', row, operation, 'read');
    if (operation === 'account.read') {
      return {status: 'confirmed', data: {account: await readAccount(env, row, context?.fetcher)}};
    }
    if (operation === 'media.list') {
      const limit = boundedInteger(params.limit, 1, 25, 10);
      const query = new URLSearchParams({
        fields: 'id,caption,media_type,permalink,timestamp', limit: String(limit),
      });
      const token = await tokenOf(env, row);
      const payload = await providerJson<unknown>(`${graphBase(env)}/me/media?${query}`, {
        headers: {Authorization: `Bearer ${token}`}, retry: 'read_safe', fetcher: context?.fetcher,
      });
      if (!isRecord(payload) || !Array.isArray(payload.data) || payload.data.length > limit) {
        throw new IntegrationError('provider_invalid_response', 502);
      }
      const media = payload.data.map(item => {
        if (!isRecord(item) || typeof item.id !== 'string' || !/^\d{1,64}$/u.test(item.id)) {
          throw new IntegrationError('provider_invalid_response', 502);
        }
        return {
          id: item.id,
          caption: item.caption === undefined || item.caption === null ? null : sanitizeText(item.caption, 500),
          media_type: sanitizeText(item.media_type, 50),
          permalink: instagramUrl(item.permalink),
          timestamp: sanitizeText(item.timestamp, 64),
        };
      });
      return {status: 'confirmed', data: {media}};
    }
    throw new IntegrationError('unsupported_operation', 400);
  },
};
