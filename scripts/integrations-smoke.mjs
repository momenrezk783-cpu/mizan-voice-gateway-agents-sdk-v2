#!/usr/bin/env node
// Gated live smoke for external integrations. Nothing runs unless
// INTEGRATIONS_SMOKE=1 is set explicitly, and provider credentials are optional:
// only providers with complete environment inputs are exercised.
//
// Safety:
// - never prints cookies, credentials, tokens, or provider response bodies
// - refuses production hosts unless INTEGRATIONS_SMOKE_ALLOW_PRODUCTION=1
// - uses an isolated test tenant session; connections are disconnected in
//   finally blocks even when verification/execution fails
// - does not run automatically in tests or deployment
//
// Required environment:
//   INTEGRATIONS_SMOKE=1
//   INTEGRATIONS_SMOKE_BASE_URL=https://<staging-worker-host>
//   INTEGRATIONS_SMOKE_SESSION=<__Host-mizan_session cookie value or header>
//
// Optional provider inputs (all must be present for that provider to run):
//   Zoho Books: INTEGRATIONS_SMOKE_ZOHO_BOOKS_REGION, _ORG_ID, _CLIENT_ID,
//               _CLIENT_SECRET, _REFRESH_TOKEN
//   Google:     INTEGRATIONS_SMOKE_GOOGLE_DRIVE_REFRESH_TOKEN and/or
//               INTEGRATIONS_SMOKE_GOOGLE_SHEETS_REFRESH_TOKEN; optional
//               _GOOGLE_CLIENT_ID, _GOOGLE_CLIENT_SECRET; Sheets execute also
//               needs _GOOGLE_SHEETS_SPREADSHEET_ID and _GOOGLE_SHEETS_RANGE
//   GitHub:     INTEGRATIONS_SMOKE_GITHUB_TOKEN
//   Instagram:  INTEGRATIONS_SMOKE_INSTAGRAM_ACCESS_TOKEN
//   Composio:   INTEGRATIONS_SMOKE_COMPOSIO_CONNECTED_ACCOUNT_ID (optional
//               INTEGRATIONS_SMOKE_COMPOSIO_USER_ID)
//
// Usage:
//   node --env-file-if-exists=.dev.vars scripts/integrations-smoke.mjs

const env = process.env;

function stop(message) {
  console.error(message);
  process.exit(2);
}

if (env.INTEGRATIONS_SMOKE !== '1') {
  stop('BLOCKED: set INTEGRATIONS_SMOKE=1 to run a live integration smoke. Automated tests never call live providers.');
}
const baseInput = env.INTEGRATIONS_SMOKE_BASE_URL?.trim();
if (!baseInput) stop('BLOCKED: INTEGRATIONS_SMOKE_BASE_URL is required (an isolated staging or preview origin).');
let base;
try {
  base = new URL(baseInput);
} catch {
  stop('BLOCKED: INTEGRATIONS_SMOKE_BASE_URL must be a valid URL.');
}
const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
if (base.protocol !== 'https:' && !(localHost && base.protocol === 'http:')) {
  stop('BLOCKED: use HTTPS for the smoke base URL.');
}
const productionHosts = new Set(['mizanconsult.com', 'www.mizanconsult.com']);
if (productionHosts.has(base.hostname) && env.INTEGRATIONS_SMOKE_ALLOW_PRODUCTION !== '1') {
  stop('BLOCKED: production hosts require INTEGRATIONS_SMOKE_ALLOW_PRODUCTION=1 and an approved test connection.');
}

const session = env.INTEGRATIONS_SMOKE_SESSION?.trim();
if (!session) stop('BLOCKED: INTEGRATIONS_SMOKE_SESSION is required (test tenant session cookie value).');
const cookieHeader = session.includes('=') ? session : `__Host-mizan_session=${session}`;
const secrets = [session];
const required = (name) => {
  const value = env[name]?.trim();
  if (!value) return null;
  secrets.push(value);
  return value;
};

async function call(path, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(new URL(path, base), {
    method,
    redirect: 'manual',
    headers: {
      Cookie: cookieHeader,
      ...(method !== 'GET' || body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(method !== 'GET' ? { Origin: base.origin } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  for (const secret of secrets) {
    if (secret && text.includes(secret)) throw new Error(`secret leak detected in response for ${path}`);
  }
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: response.status, data };
}

function providerPlans() {
  const label = 'Mizan live smoke ' + new Date().toISOString();
  const plans = [];

  const booksRegion = env.INTEGRATIONS_SMOKE_ZOHO_BOOKS_REGION?.trim();
  const booksOrg = env.INTEGRATIONS_SMOKE_ZOHO_BOOKS_ORG_ID?.trim();
  const booksClient = required('INTEGRATIONS_SMOKE_ZOHO_BOOKS_CLIENT_ID');
  const booksSecret = required('INTEGRATIONS_SMOKE_ZOHO_BOOKS_CLIENT_SECRET');
  const booksRefresh = required('INTEGRATIONS_SMOKE_ZOHO_BOOKS_REFRESH_TOKEN');
  if (booksRegion && booksOrg && booksClient && booksSecret && booksRefresh) {
    plans.push({
      provider: 'zoho_books',
      body: {
        config: { region: booksRegion, org_id: booksOrg }, account_label: label,
        credentials: { client_id: booksClient, client_secret: booksSecret, refresh_token: booksRefresh },
      },
      operation: { operation: 'invoices.list', parameters: { page: 1, per_page: 1 } },
    });
  }

  const googleClient = required('INTEGRATIONS_SMOKE_GOOGLE_CLIENT_ID');
  const googleSecret = required('INTEGRATIONS_SMOKE_GOOGLE_CLIENT_SECRET');
  const googleCreds = (refresh) => ({
    refresh_token: refresh,
    ...(googleClient && googleSecret ? { client_id: googleClient, client_secret: googleSecret } : {}),
  });
  const driveRefresh = required('INTEGRATIONS_SMOKE_GOOGLE_DRIVE_REFRESH_TOKEN');
  if (driveRefresh) {
    plans.push({
      provider: 'google_drive',
      body: { config: {}, account_label: label, credentials: googleCreds(driveRefresh) },
      operation: { operation: 'about.get', parameters: {} },
    });
  }
  const sheetsRefresh = required('INTEGRATIONS_SMOKE_GOOGLE_SHEETS_REFRESH_TOKEN');
  if (sheetsRefresh) {
    const spreadsheetId = env.INTEGRATIONS_SMOKE_GOOGLE_SHEETS_SPREADSHEET_ID?.trim();
    const range = env.INTEGRATIONS_SMOKE_GOOGLE_SHEETS_RANGE?.trim();
    plans.push({
      provider: 'google_sheets',
      body: { config: {}, account_label: label, credentials: googleCreds(sheetsRefresh) },
      operation: spreadsheetId && range ? { operation: 'values.get', parameters: { spreadsheetId, range } } : null,
      verify_only_note: spreadsheetId && range ? null : 'spreadsheetId/range not supplied; verified only',
    });
  }

  const githubToken = required('INTEGRATIONS_SMOKE_GITHUB_TOKEN');
  if (githubToken) {
    plans.push({
      provider: 'github',
      body: { config: {}, account_label: label, credentials: { token: githubToken } },
      operation: { operation: 'user.get', parameters: {} },
    });
  }

  const instagramToken = required('INTEGRATIONS_SMOKE_INSTAGRAM_ACCESS_TOKEN');
  if (instagramToken) {
    plans.push({
      provider: 'instagram',
      body: { config: {}, account_label: label, credentials: { access_token: instagramToken } },
      operation: { operation: 'account.read', parameters: {} },
    });
  }

  const composioAccount = env.INTEGRATIONS_SMOKE_COMPOSIO_CONNECTED_ACCOUNT_ID?.trim();
  if (composioAccount) {
    const userId = env.INTEGRATIONS_SMOKE_COMPOSIO_USER_ID?.trim();
    plans.push({
      provider: 'composio',
      body: {
        config: { connected_account_id: composioAccount, ...(userId ? { user_id: userId } : {}) }, account_label: label,
      },
      operation: null,
      verify_only_note: 'Composio tools are write actions; smoke verifies the connected account only',
    });
  }

  return plans;
}

const summary = {
  mode: 'live_integration_smoke',
  base_host: base.hostname,
  status_check: null,
  providers: [],
  limitations: ['No provider operation was verified unless listed with execution status confirmed.'],
};

let failed = false;
try {
  const listed = await call('/api/client/integrations');
  if (listed.status !== 200 || !Array.isArray(listed.data?.integrations)) {
    failed = true;
    summary.status_check = { ok: false, http_status: listed.status, error: listed.data?.error ?? null };
  } else {
    const sensitiveKeys = new Set(['secret_enc', 'credentials', 'refresh_token', 'client_secret', 'access_token']);
    const leak = listed.data.integrations.some(item => item && typeof item === 'object'
      && Object.keys(item).some(key => sensitiveKeys.has(key)));
    summary.status_check = { ok: !leak, http_status: 200, provider_count: listed.data.integrations.length, sensitive_keys_absent: !leak };
    if (leak) failed = true;
  }

  for (const plan of providerPlans()) {
    const record = { provider: plan.provider, save: null, verify: null, execute: null, disconnect: null, note: plan.verify_only_note ?? null };
    let saved = false;
    try {
      const put = await call(`/api/client/integrations/${plan.provider}`, { method: 'PUT', body: plan.body });
      record.save = { http_status: put.status, ok: put.data?.ok === true, error: put.data?.error ?? null };
      saved = put.status === 200 && put.data?.ok === true;
      if (!saved) {
        failed = true;
        summary.providers.push(record);
        continue;
      }
      const verify = await call(`/api/client/integrations/${plan.provider}/verify`, { method: 'POST', body: {} });
      record.verify = {
        http_status: verify.status,
        verified: verify.data?.integration?.verified === true,
        error: verify.data?.error ?? null,
      };
      if (!record.verify.verified) failed = true;

      if (plan.operation && record.verify.verified) {
        const execute = await call(`/api/client/integrations/${plan.provider}/execute`, {
          method: 'POST', body: plan.operation,
          headers: plan.operation.operation === 'tool.execute' ? { 'Idempotency-Key': 'smoke-' + crypto.randomUUID() } : {},
        });
        record.execute = {
          operation: plan.operation.operation,
          http_status: execute.status,
          confirmed: execute.data?.ok === true && execute.data?.status === 'confirmed',
          receipt_confirmed: execute.data?.receipt?.confirmed === true,
          error: execute.data?.error?.code ?? execute.data?.error ?? null,
        };
        if (!record.execute.confirmed || !record.execute.receipt_confirmed) failed = true;
      }
    } catch (error) {
      record.error = error instanceof Error ? error.message.replace(/[A-Za-z0-9_\-./]{24,}/gu, '[redacted]') : 'unexpected_error';
      failed = true;
    } finally {
      if (saved) {
        try {
          const disconnect = await call(`/api/client/integrations/${plan.provider}`, { method: 'DELETE', body: {} });
          record.disconnect = { http_status: disconnect.status, ok: disconnect.data?.ok === true, error: disconnect.data?.error ?? null };
          if (disconnect.status !== 200) failed = true;
        } catch (error) {
          record.disconnect = { ok: false, error: 'disconnect_failed' };
          failed = true;
        }
      }
    }
    summary.providers.push(record);
    console.log(`${plan.provider}: save=${record.save?.http_status ?? 'n/a'} verify=${record.verify?.verified ?? false} execute=${record.execute?.confirmed ?? 'not_run'} disconnect=${record.disconnect?.ok ?? 'not_needed'}`);
  }
} catch (error) {
  failed = true;
  summary.fatal = error instanceof SyntaxError || error instanceof TypeError ? 'request_failed' : 'smoke_failed';
}

if (!summary.providers.length) {
  summary.limitations.push('No provider credentials were supplied; only status discovery was checked.');
}
summary.result = failed ? 'failed' : 'passed_without_provider_operations_verified';
if (!failed && summary.providers.some(p => p.verify?.verified)) summary.result = 'passed_configured_checks';
console.log(JSON.stringify(summary, null, 2));
process.exit(failed ? 1 : 0);
