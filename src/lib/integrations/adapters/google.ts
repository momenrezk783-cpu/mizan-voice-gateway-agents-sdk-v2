// Read-only Google Drive and Google Sheets adapters with encrypted OAuth token caching.
import { loadCredentials, type StoredConnection } from '../store';
import { IntegrationError } from '../types';
import { getIntegrationProvider, operationDefinition } from '../registry';
import { oauthAccessToken, oauthProviderJson, type OAuthTokenConfig } from './oauth';
import {
  assertOperationAccess, boundedInteger, grantAccountId, isRecord, rejectUnknownKeys,
  safeId, sanitizePrimitiveArray, sanitizeText, secretString, validateParameters,
} from './util';
import type { AdapterEnv, AdapterExecuteResult, PreparedConnection, TenantAdapter, VerifyResult } from './types';

const DRIVE_ID = /^[A-Za-z0-9_-]{5,200}$/u;
const SHEET_ID = /^[A-Za-z0-9_-]{10,128}$/u;

function providerFor(value: 'google_drive' | 'google_sheets') {
  return getIntegrationProvider(value)!;
}

async function prepareGoogle(
  provider: 'google_drive' | 'google_sheets', env: AdapterEnv,
  rawConfig: Record<string, unknown>, rawCredentials: Record<string, unknown> | undefined, existing: StoredConnection | null,
): Promise<PreparedConnection> {
  rejectUnknownKeys(rawConfig, []);
  if (env.GOOGLE_OAUTH_CLIENT_ID !== undefined && /[\x00-\x1f\x7f]/u.test(env.GOOGLE_OAUTH_CLIENT_ID)) {
    throw new IntegrationError('oauth_client_missing', 409);
  }
  let credentials: Record<string, unknown> | undefined;
  if (rawCredentials === undefined) {
    if (!existing || existing.state === 'disabled' || !existing.secret_enc) {
      throw new IntegrationError('credentials_required', 400);
    }
  } else {
    if (!isRecord(rawCredentials)) throw new IntegrationError('invalid_credentials', 400);
    rejectUnknownKeys(rawCredentials, ['refresh_token', 'client_id', 'client_secret']);
    const refreshToken = secretString(rawCredentials.refresh_token, 16, 4096);
    const hasClientId = rawCredentials.client_id !== undefined;
    const hasClientSecret = rawCredentials.client_secret !== undefined;
    if (hasClientId !== hasClientSecret) throw new IntegrationError('invalid_credentials', 400);
    credentials = {
      refresh_token: refreshToken,
      ...(hasClientId ? {
        client_id: secretString(rawCredentials.client_id, 8, 4096),
        client_secret: secretString(rawCredentials.client_secret, 8, 4096),
      } : {}),
    };
  }
  if (credentials === undefined && !existing?.account_id) throw new IntegrationError('credentials_required', 400);
  const accountId = credentials
    ? await grantAccountId(provider, String(credentials.refresh_token))
    : existing!.account_id!;
  return {
    authKind: 'oauth2_refresh',
    config: {},
    ...(credentials ? {credentials} : {}),
    accountId,
    accountLabel: null,
    scopes: providerFor(provider).scopes,
  };
}

async function googleTokenConfig(
  env: AdapterEnv, row: StoredConnection, provider: 'google_drive' | 'google_sheets',
  fetcher?: typeof fetch, extra: {forceRefresh?: boolean; requireObservedScopes?: boolean} = {},
): Promise<OAuthTokenConfig> {
  const credentials = await loadCredentials(env, row);
  let clientId = typeof credentials.client_id === 'string' && credentials.client_id ? credentials.client_id : env.GOOGLE_OAUTH_CLIENT_ID;
  let clientSecret = typeof credentials.client_secret === 'string' && credentials.client_secret ? credentials.client_secret : env.GOOGLE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new IntegrationError('oauth_client_missing', 409);
  try {
    clientId = secretString(clientId, 8, 4096);
    clientSecret = secretString(clientSecret, 8, 4096);
  } catch {
    throw new IntegrationError('oauth_client_missing', 409);
  }
  return {
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientId,
    clientSecret,
    requiredScopes: providerFor(provider).scopes,
    fetcher,
    forceRefresh: extra.forceRefresh === true,
    requireObservedScopes: extra.requireObservedScopes === true,
  };
}

function scrubScalar(value: unknown, max = 300): string | number | boolean | null {
  if (typeof value === 'string') return value.slice(0, max);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  return null;
}

function sanitizeDriveUser(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  return {
    displayName: sanitizeText(value.displayName, 200),
    emailAddress: sanitizeText(value.emailAddress, 254),
    permissionId: sanitizeText(value.permissionId, 200),
  };
}

function sanitizeQuota(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const quota = (key: string) => {
    const item = value[key];
    if (typeof item === 'string' && /^\d{1,20}$/u.test(item)) return item;
    if (typeof item === 'number' && Number.isFinite(item) && item >= 0) return String(Math.trunc(item));
    return null;
  };
  return {limit: quota('limit'), usage: quota('usage'), usageInDrive: quota('usageInDrive'), usageInDriveTrash: quota('usageInDriveTrash')};
}

const FILE_FIELDS = ['id', 'name', 'mimeType', 'modifiedTime', 'size', 'trashed'] as const;

function pickFile(value: unknown, fields: readonly string[] = FILE_FIELDS): Record<string, unknown> {
  if (!isRecord(value)) throw new IntegrationError('provider_invalid_response', 502);
  const output: Record<string, unknown> = {};
  for (const field of fields) {
    if (value[field] === undefined) continue;
    const scrub = scrubScalar(value[field], field === 'name' ? 500 : 200);
    if (scrub !== null) output[field] = scrub;
  }
  return output;
}

async function driveAbout(env: AdapterEnv, row: StoredConnection, fetcher?: typeof fetch, forceRefresh = false) {
  const tokenConfig = await googleTokenConfig(env, row, 'google_drive', fetcher, {forceRefresh});
  const payload = await oauthProviderJson<unknown>(env, row, tokenConfig,
    'https://www.googleapis.com/drive/v3/about?fields=user,storageQuota');
  if (!isRecord(payload)) throw new IntegrationError('provider_invalid_response', 502);
  const user = sanitizeDriveUser(payload.user);
  if (!user || (!user.emailAddress && !user.permissionId)) {
    throw new IntegrationError('provider_invalid_response', 502);
  }
  return {user, storageQuota: sanitizeQuota(payload.storageQuota)};
}

const driveAdapter: TenantAdapter = {
  provider: 'google_drive',
  prepare: (env, config, credentials, existing) => prepareGoogle('google_drive', env, config, credentials, existing),

  async verify(env, row, fetcher): Promise<VerifyResult> {
    const about = await driveAbout(env, row, fetcher, true);
    const user = about.user;
    const accountId = `google-drive:${String(user.permissionId ?? user.emailAddress)}`;
    return {
      accountId,
      accountLabel: row.account_label ?? sanitizeText(user.emailAddress ?? user.displayName, 200),
    };
  },

  async execute(env, row, operation, params, context): Promise<AdapterExecuteResult> {
    const definition = operationDefinition('google_drive', operation);
    if (!definition || definition.access !== 'read') throw new IntegrationError('unsupported_operation', 400);
    validateParameters(operation, params, definition.parameters);
    assertOperationAccess('google_drive', row, operation, 'read');
    const fetcher = context?.fetcher;
    if (operation === 'about.get') {
      const about = await driveAbout(env, row, fetcher);
      return {status: 'confirmed', data: about};
    }
    const tokenConfig = await googleTokenConfig(env, row, 'google_drive', fetcher);
    if (operation === 'files.list') {
      const pageSize = boundedInteger(params.pageSize, 1, 100, 25);
      const query = new URLSearchParams({
        pageSize: String(pageSize), q: 'trashed = false',
        fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,size)',
      });
      const payload = await oauthProviderJson<unknown>(env, row, tokenConfig,
        `https://www.googleapis.com/drive/v3/files?${query}`);
      if (!isRecord(payload) || !Array.isArray(payload.files) || payload.files.length > pageSize) {
        throw new IntegrationError('provider_invalid_response', 502);
      }
      const files = payload.files.map(item => pickFile(item, ['id', 'name', 'mimeType', 'modifiedTime', 'size']));
      const next = payload.nextPageToken === undefined ? null : sanitizeText(payload.nextPageToken, 2000);
      return {status: 'confirmed', data: {files, nextPageToken: next}};
    }
    if (operation === 'files.get') {
      const fileId = safeId(params.fileId, DRIVE_ID, 'invalid_parameters');
      const query = new URLSearchParams({fields: 'id,name,mimeType,modifiedTime,size,trashed'});
      const payload = await oauthProviderJson<unknown>(env, row, tokenConfig,
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${query}`);
      const file = pickFile(payload);
      if (file.id !== fileId) throw new IntegrationError('provider_invalid_response', 502);
      return {status: 'confirmed', data: {file}};
    }
    throw new IntegrationError('unsupported_operation', 400);
  },
};

const sheetsAdapter: TenantAdapter = {
  provider: 'google_sheets',
  prepare: (env, config, credentials, existing) => prepareGoogle('google_sheets', env, config, credentials, existing),

  async verify(env, row, fetcher): Promise<VerifyResult> {
    const tokenConfig = await googleTokenConfig(env, row, 'google_sheets', fetcher, {
      forceRefresh: true, requireObservedScopes: true,
    });
    await oauthAccessToken(env, row, tokenConfig);
    return {accountLabel: row.account_label ?? 'Google Sheets account'};
  },

  async execute(env, row, operation, params, context): Promise<AdapterExecuteResult> {
    const definition = operationDefinition('google_sheets', operation);
    if (!definition || definition.access !== 'read') throw new IntegrationError('unsupported_operation', 400);
    validateParameters(operation, params, definition.parameters);
    assertOperationAccess('google_sheets', row, operation, 'read');
    const tokenConfig = await googleTokenConfig(env, row, 'google_sheets', context?.fetcher);
    if (operation === 'spreadsheets.get') {
      const spreadsheetId = safeId(params.spreadsheetId, SHEET_ID, 'invalid_parameters');
      const query = new URLSearchParams({
        fields: 'properties.spreadsheetId,properties.title,properties.locale,properties.timeZone,sheets.properties(sheetId,title,index,gridProperties.rowCount,gridProperties.columnCount)',
      });
      const payload = await oauthProviderJson<unknown>(env, row, tokenConfig,
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?${query}`);
      if (!isRecord(payload) || !isRecord(payload.properties) || payload.properties.spreadsheetId !== spreadsheetId) {
        throw new IntegrationError('provider_invalid_response', 502);
      }
      const properties = payload.properties;
      const sheets = payload.sheets === undefined ? [] : payload.sheets;
      if (!Array.isArray(sheets) || sheets.length > 100) throw new IntegrationError('provider_invalid_response', 502);
      const sanitizedSheets = sheets.map(sheet => {
        if (!isRecord(sheet) || !isRecord(sheet.properties)) throw new IntegrationError('provider_invalid_response', 502);
        const props = sheet.properties;
        const grid = isRecord(props.gridProperties) ? props.gridProperties : {};
        return {
          sheetId: typeof props.sheetId === 'number' && Number.isFinite(props.sheetId) ? props.sheetId : null,
          title: sanitizeText(props.title, 200),
          index: typeof props.index === 'number' && Number.isFinite(props.index) ? props.index : null,
          rowCount: typeof grid.rowCount === 'number' && Number.isFinite(grid.rowCount) ? grid.rowCount : null,
          columnCount: typeof grid.columnCount === 'number' && Number.isFinite(grid.columnCount) ? grid.columnCount : null,
        };
      });
      return {
        status: 'confirmed',
        data: {
          spreadsheet: {
            spreadsheetId,
            title: sanitizeText(properties.title, 200),
            locale: sanitizeText(properties.locale, 50),
            timeZone: sanitizeText(properties.timeZone, 100),
          },
          sheets: sanitizedSheets,
        },
      };
    }
    if (operation === 'values.get') {
      const spreadsheetId = safeId(params.spreadsheetId, SHEET_ID, 'invalid_parameters');
      if (typeof params.range !== 'string' || params.range.length < 1 || params.range.length > 200
          || /[\x00-\x1f\x7f]/u.test(params.range)) {
        throw new IntegrationError('invalid_parameters', 400);
      }
      const query = new URLSearchParams({majorDimension: 'ROWS'});
      const payload = await oauthProviderJson<unknown>(env, row, tokenConfig,
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(params.range)}?${query}`);
      if (!isRecord(payload)) throw new IntegrationError('provider_invalid_response', 502);
      const rows = payload.values === undefined ? [] : payload.values;
      if (!Array.isArray(rows) || rows.length > 500) throw new IntegrationError('provider_invalid_response', 502);
      const values = rows.map(row => {
        if (!Array.isArray(row) || row.length > 100) throw new IntegrationError('provider_invalid_response', 502);
        const cells = sanitizePrimitiveArray(row);
        if (!cells) throw new IntegrationError('provider_invalid_response', 502);
        return cells;
      });
      return {
        status: 'confirmed',
        data: {
          range: sanitizeText(payload.range, 300),
          majorDimension: payload.majorDimension === 'COLUMNS' ? 'COLUMNS' : 'ROWS',
          values,
        },
      };
    }
    throw new IntegrationError('unsupported_operation', 400);
  },
};

export const googleAdapters: Record<'google_drive' | 'google_sheets', TenantAdapter> = {
  google_drive: driveAdapter,
  google_sheets: sheetsAdapter,
};
