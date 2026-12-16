// Read-only Zoho Books adapter (invoices and contacts) with region pinning.
import { REGIONS, type ZohoRegion } from '../../zoho/connection';
import { loadCredentials, type StoredConnection } from '../store';
import { IntegrationError } from '../types';
import { getIntegrationProvider, operationDefinition } from '../registry';
import { oauthProviderJson } from './oauth';
import {
  assertOperationAccess, assertRowScopes, isRecord, parseJsonRecord, rejectUnknownKeys,
  safeId, secretString, validateParameters, boundedInteger,
} from './util';
import type { AdapterEnv, AdapterExecuteResult, PreparedConnection, TenantAdapter, VerifyResult } from './types';

const REGION_NAMES = new Set(Object.keys(REGIONS));
const NUMERIC_ID = /^[1-9]\d{0,39}$/;
const SCOPES = getIntegrationProvider('zoho_books')!.scopes;

interface BooksConfig { region: ZohoRegion; org_id: string }

function parseConfig(row: { config_json: string }): BooksConfig {
  const config = parseJsonRecord(row.config_json, 'zoho_books_config_invalid');
  if (typeof config.region !== 'string' || !REGION_NAMES.has(config.region)
      || typeof config.org_id !== 'string' || !NUMERIC_ID.test(config.org_id)) {
    throw new IntegrationError('zoho_books_config_invalid', 409);
  }
  return { region: config.region as ZohoRegion, org_id: config.org_id };
}

async function oauthConfig(env: AdapterEnv, row: StoredConnection, config: BooksConfig, fetcher?: typeof fetch, forceRefresh = false) {
  const credentials = await loadCredentials(env, row);
  let clientId: string;
  let clientSecret: string;
  try {
    clientId = secretString(credentials.client_id, 8, 4096);
    clientSecret = secretString(credentials.client_secret, 8, 4096);
  } catch {
    throw new IntegrationError('credentials_missing', 409);
  }
  const expectedDomain = REGIONS[config.region].api;
  return {
    tokenUrl: `${REGIONS[config.region].accounts}/oauth/v2/token`,
    clientId,
    clientSecret,
    requiredScopes: SCOPES,
    fetcher,
    forceRefresh,
    headerPrefix: 'Zoho-oauthtoken ',
    retry: 'read_safe' as const,
    validatePayload(payload: Record<string, unknown>) {
      if (payload.api_domain !== undefined && payload.api_domain !== expectedDomain) {
        throw new IntegrationError('provider_token_region_mismatch', 409);
      }
    },
  };
}

function scrubField(value: unknown): string | number | boolean | null {
  if (typeof value === 'string') return value.slice(0, 300);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  return null;
}

const INVOICE_FIELDS = ['invoice_id', 'invoice_number', 'status', 'customer_id', 'customer_name', 'date', 'due_date', 'total', 'balance', 'currency_code'] as const;
const CONTACT_FIELDS = ['contact_id', 'contact_name', 'company_name', 'email', 'phone', 'status'] as const;

function pick<T extends readonly string[]>(source: Record<string, unknown>, fields: T): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const field of fields) output[field] = scrubField(source[field]);
  return output;
}

async function executeRead(
  env: AdapterEnv, row: StoredConnection, operation: string, params: Record<string, unknown>, fetcher?: typeof fetch,
): Promise<AdapterExecuteResult> {
  const definition = operationDefinition('zoho_books', operation);
  if (!definition || definition.access !== 'read') throw new IntegrationError('unsupported_operation', 400);
  validateParameters(operation, params, definition.parameters);
  assertOperationAccess('zoho_books', row, operation, 'read');
  const config = parseConfig(row);
  const tokenConfig = await oauthConfig(env, row, config, fetcher);
  const base = `${REGIONS[config.region].api}/books/v3`;

  if (operation === 'invoices.list' || operation === 'contacts.list') {
    const page = boundedInteger(params.page, 1, 1000, 1);
    const perPage = boundedInteger(params.per_page, 1, 50, 25);
    const resource = operation === 'invoices.list' ? 'invoices' : 'contacts';
    const query = new URLSearchParams({ organization_id: config.org_id, page: String(page), per_page: String(perPage) });
    const payload = await oauthProviderJson<unknown>(env, row, tokenConfig, `${base}/${resource}?${query}`);
    if (!isRecord(payload) || payload.code !== 0) throw new IntegrationError('provider_invalid_response', 502);
    const items = payload[resource];
    if (!Array.isArray(items) || items.length > perPage) throw new IntegrationError('provider_invalid_response', 502);
    const sanitized = items.map(item => {
      if (!isRecord(item)) throw new IntegrationError('provider_invalid_response', 502);
      return pick(item, resource === 'invoices' ? INVOICE_FIELDS : CONTACT_FIELDS);
    });
    const pageContext = isRecord(payload.page_context) ? payload.page_context : {};
    return {
      status: 'confirmed',
      data: {
        items: sanitized,
        page: typeof pageContext.page === 'number' ? pageContext.page : page,
        per_page: typeof pageContext.per_page === 'number' ? pageContext.per_page : perPage,
        has_more: pageContext.has_more_page === true,
      },
    };
  }

  if (operation === 'invoices.get') {
    const invoiceId = safeId(params.invoice_id, NUMERIC_ID, 'invalid_parameters');
    const query = new URLSearchParams({ organization_id: config.org_id });
    const payload = await oauthProviderJson<unknown>(env, row, tokenConfig, `${base}/invoices/${invoiceId}?${query}`);
    if (!isRecord(payload) || payload.code !== 0 || !isRecord(payload.invoice)
        || String(payload.invoice.invoice_id) !== invoiceId) {
      throw new IntegrationError('provider_invalid_response', 502);
    }
    return {status: 'confirmed', data: {invoice: pick(payload.invoice, INVOICE_FIELDS)}};
  }
  throw new IntegrationError('unsupported_operation', 400);
}

export const zohoBooksAdapter: TenantAdapter = {
  provider: 'zoho_books',

  async prepare(_env, rawConfig, rawCredentials, existing): Promise<PreparedConnection> {
    rejectUnknownKeys(rawConfig, ['region', 'org_id']);
    const region = safeId(rawConfig.region, /^[a-z]{2}$/u);
    if (!REGION_NAMES.has(region)) throw new IntegrationError('invalid_input', 400);
    const orgId = safeId(rawConfig.org_id, NUMERIC_ID);
    const config = { region, org_id: orgId };
    let credentials: Record<string, unknown> | undefined;
    if (rawCredentials === undefined) {
      const previous = existing ? (() => {
        try { return parseJsonRecord(existing.config_json); } catch { return {}; }
      })() : null;
      if (!existing || existing.state === 'disabled' || !existing.secret_enc) {
        throw new IntegrationError('credentials_required', 400);
      }
      if (previous && previous.region !== region) throw new IntegrationError('credentials_required', 400);
    } else {
      if (!isRecord(rawCredentials)) throw new IntegrationError('invalid_credentials', 400);
      rejectUnknownKeys(rawCredentials, ['client_id', 'client_secret', 'refresh_token']);
      credentials = {
        client_id: secretString(rawCredentials.client_id, 8, 4096),
        client_secret: secretString(rawCredentials.client_secret, 8, 4096),
        refresh_token: secretString(rawCredentials.refresh_token, 8, 4096),
      };
    }
    return {
      authKind: 'zoho_oauth_refresh',
      config,
      ...(credentials ? {credentials} : {}),
      accountId: `${region}:${orgId}`,
      accountLabel: null,
      scopes: SCOPES,
    };
  },

  async verify(env, row, fetcher): Promise<VerifyResult> {
    const config = parseConfig(row);
    assertRowScopes(row, ['ZohoBooks.invoices.READ']);
    const tokenConfig = await oauthConfig(env, row, config, fetcher, true);
    const query = new URLSearchParams({ organization_id: config.org_id, page: '1', per_page: '1' });
    const payload = await oauthProviderJson<unknown>(env, row, tokenConfig,
      `${REGIONS[config.region].api}/books/v3/invoices?${query}`);
    if (!isRecord(payload) || payload.code !== 0 || !Array.isArray(payload.invoices)) {
      throw new IntegrationError('zoho_books_unverified', 409);
    }
    return {accountId: `${config.region}:${config.org_id}`, accountLabel: row.account_label ?? `Zoho Books ${config.org_id} (${config.region})`};
  },

  async execute(env, row, operation, params, context): Promise<AdapterExecuteResult> {
    return executeRead(env, row, operation, params, context?.fetcher);
  },
};
