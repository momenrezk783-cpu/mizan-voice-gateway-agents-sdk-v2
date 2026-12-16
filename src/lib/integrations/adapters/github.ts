// Read-only GitHub adapter using a fine-grained access token in headers only.
import { providerJson } from '../http';
import { loadCredentials, type StoredConnection } from '../store';
import { IntegrationError } from '../types';
import { getIntegrationProvider, operationDefinition } from '../registry';
import {
  assertOperationAccess, grantAccountId, isRecord, rejectUnknownKeys, safeId, sanitizeText,
  secretString, tokenString, validateParameters,
} from './util';
import type { AdapterEnv, AdapterExecuteResult, PreparedConnection, TenantAdapter, VerifyResult } from './types';

const API = 'https://api.github.com';
const SCOPES = getIntegrationProvider('github')!.scopes;
const NAME = /^[A-Za-z0-9_.-]{1,100}$/u;
const LOGIN = /^[A-Za-z0-9-]{1,39}$/u;

function headers(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Mizan-Integrations',
  };
}

async function tokenOf(env: AdapterEnv, row: StoredConnection): Promise<string> {
  const credentials = await loadCredentials(env, row);
  return tokenString(credentials.token, 20, 512);
}

function sanitizeAccount(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new IntegrationError('provider_invalid_response', 502);
  const id = typeof value.id === 'number' && Number.isSafeInteger(value.id) ? String(value.id)
    : typeof value.id === 'string' && /^\d{1,30}$/u.test(value.id) ? value.id : null;
  if (!id || typeof value.login !== 'string' || !LOGIN.test(value.login)) {
    throw new IntegrationError('provider_invalid_response', 502);
  }
  return {id, login: value.login, name: value.name === undefined || value.name === null ? null : sanitizeText(value.name, 200)};
}

function githubUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 300) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' ? value : null;
  } catch {
    return null;
  }
}

async function getUser(env: AdapterEnv, row: StoredConnection, fetcher?: typeof fetch): Promise<Record<string, unknown>> {
  const payload = await providerJson<unknown>(`${API}/user`, {headers: headers(await tokenOf(env, row)), retry: 'read_safe', fetcher});
  return sanitizeAccount(payload);
}

export const githubAdapter: TenantAdapter = {
  provider: 'github',

  async prepare(_env, rawConfig, rawCredentials, existing): Promise<PreparedConnection> {
    rejectUnknownKeys(rawConfig, []);
    let credentials: Record<string, unknown> | undefined;
    if (rawCredentials === undefined) {
      if (!existing || existing.state === 'disabled' || !existing.secret_enc || !existing.account_id) {
        throw new IntegrationError('credentials_required', 400);
      }
    } else {
      if (!isRecord(rawCredentials)) throw new IntegrationError('invalid_credentials', 400);
      rejectUnknownKeys(rawCredentials, ['token']);
      const token = secretString(rawCredentials.token, 20, 512);
      if (!/^[A-Za-z0-9_]+$/u.test(token)) throw new IntegrationError('invalid_credentials', 400);
      credentials = {token};
    }
    return {
      authKind: 'access_token',
      config: {},
      ...(credentials ? {credentials} : {}),
      accountId: credentials ? await grantAccountId('github', String(credentials.token)) : existing!.account_id!,
      accountLabel: null,
      scopes: SCOPES,
    };
  },

  async verify(env, row, fetcher): Promise<VerifyResult> {
    const account = await getUser(env, row, fetcher);
    return {
      accountId: `github:${String(account.id)}`,
      accountLabel: row.account_label ?? String(account.login),
    };
  },

  async execute(env, row, operation, params, context): Promise<AdapterExecuteResult> {
    const definition = operationDefinition('github', operation);
    if (!definition || definition.access !== 'read') throw new IntegrationError('unsupported_operation', 400);
    validateParameters(operation, params, definition.parameters);
    assertOperationAccess('github', row, operation, 'read');
    const fetcher = context?.fetcher;
    if (operation === 'user.get') {
      return {status: 'confirmed', data: {account: await getUser(env, row, fetcher)}};
    }
    const owner = safeId(params.owner, NAME, 'invalid_parameters');
    const repo = safeId(params.repo, NAME, 'invalid_parameters');
    if (owner === '.' || owner === '..' || repo === '.' || repo === '..') throw new IntegrationError('invalid_parameters', 400);
    const token = await tokenOf(env, row);
    if (operation === 'repo.get') {
      const payload = await providerJson<unknown>(`${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
        headers: headers(token), retry: 'read_safe', fetcher,
      });
      if (!isRecord(payload)) throw new IntegrationError('provider_invalid_response', 502);
      const fullName = typeof payload.full_name === 'string' ? payload.full_name : '';
      if (fullName.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
        throw new IntegrationError('provider_invalid_response', 502);
      }
      const id = typeof payload.id === 'number' && Number.isSafeInteger(payload.id) ? String(payload.id) : null;
      return {
        status: 'confirmed',
        data: {
          repository: {
            id,
            full_name: fullName,
            private: payload.private === true,
            archived: payload.archived === true,
            default_branch: sanitizeText(payload.default_branch, 100),
            html_url: githubUrl(payload.html_url),
            description: payload.description === undefined || payload.description === null ? null : sanitizeText(payload.description, 500),
          },
        },
      };
    }
    if (operation === 'issues.list') {
      const state = params.state === undefined ? 'open' : params.state;
      if (state !== 'open' && state !== 'closed' && state !== 'all') throw new IntegrationError('invalid_parameters', 400);
      const query = new URLSearchParams({state, per_page: '50'});
      const payload = await providerJson<unknown>(`${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${query}`, {
        headers: headers(token), retry: 'read_safe', fetcher,
      });
      if (!Array.isArray(payload) || payload.length > 50) throw new IntegrationError('provider_invalid_response', 502);
      const issues = payload.map(item => {
        if (!isRecord(item) || typeof item.number !== 'number' || !Number.isSafeInteger(item.number)) {
          throw new IntegrationError('provider_invalid_response', 502);
        }
        return {
          number: item.number,
          title: sanitizeText(item.title, 300),
          state: item.state === 'closed' ? 'closed' : 'open',
          created_at: sanitizeText(item.created_at, 64),
          updated_at: sanitizeText(item.updated_at, 64),
          html_url: githubUrl(item.html_url),
          is_pull_request: isRecord(item.pull_request),
        };
      });
      return {status: 'confirmed', data: {issues}};
    }
    throw new IntegrationError('unsupported_operation', 400);
  },
};
