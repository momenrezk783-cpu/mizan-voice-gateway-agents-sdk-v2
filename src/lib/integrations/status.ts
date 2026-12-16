// Tenant-scoped integration status discovery. Read-only: never returns
// credentials and never makes provider requests. Missing optional tables or
// migrations are reported as unverified instead of crashing discovery.
import { zohoMailConfig, type ZohoMailEnv } from '../mail/zoho-config';
import { INTEGRATION_PROVIDERS } from './registry';
import type { IntegrationProviderDefinition, IntegrationProviderId, IntegrationStatus, IntegrationState } from './types';

const MAIL_REGIONS = new Set(['us', 'eu', 'in', 'au', 'jp', 'ca']);

export interface IntegrationStatusEnv extends Partial<ZohoMailEnv> {
  DB: D1Database;
  CONTACT_ENC_KEY?: string;
  ENVIRONMENT?: string;
  ZOHO_MAIL_TRANSPORT?: string;
  ZOHO_MAIL_API_REGION?: string;
  ZOHO_MAIL_API_CLIENT_ID?: string;
  ZOHO_MAIL_API_CLIENT_SECRET?: string;
  ZOHO_MAIL_API_REFRESH_TOKEN?: string;
  ZOHO_MAIL_API_TEST_RECIPIENT?: string;
  MIZAN_BUSINESS_MAIL_ENABLED?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_VERIFY_TOKEN?: string;
  COMPANY_OPERATIONS?: string;
  WHATSAPP_TENANT?: string;
  WHATSAPP_PHONE_ID?: string;
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
  META_APP_SECRET?: string;
  COMPOSIO_API_KEY?: string;
}

export function mailProviderConfigured(env: IntegrationStatusEnv): boolean {
  if (zohoMailConfig(env as ZohoMailEnv)) return true;
  const region = env.ZOHO_MAIL_API_REGION ?? 'us';
  const apiReady = !!(env.ZOHO_MAIL_API_CLIENT_ID && env.ZOHO_MAIL_API_CLIENT_SECRET
    && env.ZOHO_MAIL_API_REFRESH_TOKEN && env.ZOHO_MAIL_FROM && MAIL_REGIONS.has(region));
  if (!apiReady) return false;
  const preview = ['preview', 'staging'].includes(env.ENVIRONMENT ?? '') && env.ZOHO_MAIL_TRANSPORT === 'api';
  const production = env.ENVIRONMENT === 'production' && env.MIZAN_BUSINESS_MAIL_ENABLED === 'enabled';
  return preview || production;
}

interface ZohoRow { service: string; enabled: number; has_credential: number }
interface IntegrationRow {
  provider: string; state: string; account_label: string | null; verified_at: number | null;
  has_credential: number; scopes_json: string;
}
interface ChannelRow { provider: string; label: string | null; state: string; has_credential: number }
interface PageRow { page_name: string | null; page_id: string | null; token_enc: string | null }

async function safe<T>(promise: Promise<T>, fallback: T | undefined): Promise<T | undefined> {
  try { return await promise; } catch { return fallback; }
}

function baseStatus(definition: IntegrationProviderDefinition, patch: Partial<IntegrationStatus> = {}): IntegrationStatus {
  return {
    provider: definition.id,
    label: definition.label,
    category: definition.category,
    auth: definition.auth,
    authOwner: definition.authOwner,
    manageable: definition.manageable,
    state: 'unavailable',
    configured: false,
    verified: false,
    verified_at: null,
    account_label: null,
    scopes: definition.scopes,
    operations: definition.operations,
    ...patch,
  };
}

function configured(definition: IntegrationProviderDefinition, patch: Partial<IntegrationStatus> = {}): IntegrationStatus {
  return baseStatus(definition, { state: 'configured', configured: true, ...patch });
}

async function discover(env: IntegrationStatusEnv, slug: string): Promise<{
  zoho: ZohoRow[] | undefined;
  integrations: IntegrationRow[] | undefined;
  telegramLinked: boolean | undefined;
  page: PageRow | null | undefined;
  channels: ChannelRow[] | undefined;
}> {
  const [zoho, integrations, telegram, page, channels] = await Promise.all([
    safe(Promise.resolve().then(() => env.DB.prepare(
      "SELECT service,enabled,secret_enc IS NOT NULL AS has_credential FROM zoho_integrations WHERE tenant_slug=?",
    ).bind(slug).all<ZohoRow>()).then(result => result.results), undefined),
    safe(Promise.resolve().then(() => env.DB.prepare(
      "SELECT provider,state,account_label,verified_at,secret_enc IS NOT NULL AS has_credential,scopes_json FROM integration_connections WHERE tenant_slug=? AND state<>'disabled'",
    ).bind(slug).all<IntegrationRow>()).then(result => result.results), undefined),
    safe(Promise.resolve().then(() => env.DB.prepare(
      'SELECT 1 AS found FROM telegram_links WHERE tenant_slug=? LIMIT 1',
    ).bind(slug).first<{ found: number }>()).then(row => !!row), undefined),
    safe(Promise.resolve().then(() => env.DB.prepare(
      'SELECT page_name,page_id,token_enc FROM company_settings WHERE tenant_slug=?',
    ).bind(slug).first<PageRow>()), undefined),
    safe(Promise.resolve().then(() => env.DB.prepare(
      'SELECT provider,label,state,credential_enc IS NOT NULL AND length(credential_enc)>0 AS has_credential FROM customer_channels WHERE tenant_slug=?',
    ).bind(slug).all<ChannelRow>()).then(result => result.results), undefined),
  ]);
  return { zoho, integrations, telegramLinked: telegram, page, channels };
}

/** Returns one truthful status entry per registered provider, in registry order. */
export async function listIntegrationStatuses(env: IntegrationStatusEnv, slug: string): Promise<IntegrationStatus[]> {
  const data = await discover(env, slug);
  const channel = (provider: string) => data.channels?.find(row => row.provider === provider);
  const integration = (provider: string) => data.integrations?.find(row => row.provider === provider);

  return INTEGRATION_PROVIDERS.map(definition => {
    const id: IntegrationProviderId = definition.id;
    if (definition.storage === 'integration_connections') {
      if (data.integrations === undefined) {
        return baseStatus(definition, { state: 'unverified' });
      }
      const row = integration(id);
      if (!row || row.has_credential !== 1) return baseStatus(definition);
      if (id === 'composio' && !env.COMPOSIO_API_KEY) return baseStatus(definition);
      let scopes: readonly string[] = definition.scopes;
      try {
        const stored = JSON.parse(row.scopes_json);
        if (Array.isArray(stored) && stored.length && stored.every(scope => typeof scope === 'string')) scopes = stored;
      } catch { /* fall back to registry scopes */ }
      return configured(definition, {
        verified: row.state === 'verified',
        verified_at: row.verified_at,
        account_label: row.account_label,
        scopes,
      });
    }

    switch (id) {
      case 'zoho_crm':
      case 'zoho_desk':
      case 'zoho_bookings':
      case 'zoho_billing': {
        if (data.zoho === undefined) return baseStatus(definition, { state: 'unverified' });
        const service = id.slice(5);
        const row = data.zoho.find(item => item.service === service && item.enabled === 1 && item.has_credential === 1);
        return row ? configured(definition) : baseStatus(definition);
      }
      case 'zoho_mail':
        return mailProviderConfigured(env) ? configured(definition) : baseStatus(definition);
      case 'telegram': {
        if (data.telegramLinked === undefined) return baseStatus(definition, { state: 'unverified' });
        const primary = !!(env.TELEGRAM_BOT_TOKEN && (env.TELEGRAM_WEBHOOK_SECRET || env.TELEGRAM_VERIFY_TOKEN));
        return data.telegramLinked || primary ? configured(definition) : baseStatus(definition);
      }
      case 'whatsapp': {
        if (data.channels === undefined) return baseStatus(definition, { state: 'unverified' });
        const row = channel('whatsapp');
        const linked = row?.state === 'connected' && row?.has_credential === 1;
        const legacy = !!(env.COMPANY_OPERATIONS === 'enabled' && env.WHATSAPP_TENANT === slug
          && env.WHATSAPP_PHONE_ID && env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_VERIFY_TOKEN && env.META_APP_SECRET);
        return linked
          ? configured(definition, { account_label: row?.label ?? null })
          : legacy ? configured(definition) : baseStatus(definition);
      }
      case 'messenger': {
        if (data.channels === undefined) return baseStatus(definition, { state: 'unverified' });
        const row = channel('messenger');
        return row?.state === 'connected' && row?.has_credential === 1
          ? configured(definition, { account_label: row.label ?? null }) : baseStatus(definition);
      }
      case 'facebook': {
        if (data.page === undefined) return baseStatus(definition, { state: 'unverified' });
        const ready = !!(data.page?.page_id && data.page?.token_enc && env.COMPANY_OPERATIONS === 'enabled');
        return ready ? configured(definition, { account_label: data.page?.page_name ?? null }) : baseStatus(definition);
      }
      default: {
        const unknown: IntegrationState = 'unverified';
        return baseStatus(definition, { state: unknown });
      }
    }
  });
}
