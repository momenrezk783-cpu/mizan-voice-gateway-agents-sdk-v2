// Sanitized runtime configuration diagnostics for Mizan Voice.
//
// Every feature state is derived from the bindings and variables that actually
// exist at runtime. Nothing is activated here: a feature whose dependency is
// missing is reported as such instead of pretending to be available.
//
// States:
//   available             – enabled and all required dependencies are present
//   configuration_required – intentionally optional, needs configuration
//   disabled              – explicitly turned off by configuration
//   unavailable           – required binding/secret is missing
//   failed                – configured but internally inconsistent

export type FeatureState = 'available' | 'configuration_required' | 'disabled' | 'unavailable' | 'failed';

export interface FeatureStatus {
  state: FeatureState;
  enabled: boolean;
  missing: string[];
  note?: string;
}

export interface RuntimeEnv {
  DB?: unknown;
  ASSETS?: unknown;
  AI?: unknown;
  TENANT_CONFIG?: unknown;
  BACKGROUND_QUEUE?: unknown;
  MIZAN_VOICE_AGENT?: unknown;
  AUDIO_BUCKET?: unknown;
  VOICE_METRICS?: unknown;
  SESSION_SECRET?: string;
  CONTACT_ENC_KEY?: string;
  ADMIN_PASSKEY_HASH?: string;
  COMPANY_OPERATIONS?: string;
  COMPANY_THINK?: unknown;
  COMPANY_PI?: unknown;
  COMPANY_CODE?: unknown;
  VOICE_DEVICE_TENANTS?: string;
  MESSAGE_RETENTION_DAYS?: string;
  MIZAN_ACCOUNT_ORIGIN?: string;
  MIZAN_CUSTOMER_MESSAGING?: string;
  MIZAN_CUSTOMER_MESSENGER?: string;
  MIZAN_META_CHANNELS?: string;
  MIZAN_MESSENGER_PERSONAL?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_VERIFY_TOKEN?: string;
  DEEPGRAM_API_KEY?: string;
  GOOGLE_TTS_API_KEY?: string;
  ELEVENLABS_TTS_KEY?: string;
  GRADIUM_API_KEY?: string;
  GRADIUM_VOICE_ID?: string;
  KEMETONE_API_KEY?: string;
  KEMETONE_BASE_URL?: string;
  MIZAN_HUB_ORIGIN?: string;
  MIZAN_HUB_CLIENT_ID?: string;
  MIZAN_HUB_CLIENT_SECRET?: string;
  CENTRAL_AUTH_ENABLED?: string;
  OPENROUTER_API_KEY?: string;
  PRIMARY_LLM?: string;
  FALLBACK_LLM?: string;
  VOICE_WS_BASE?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  COMPOSIO_API_KEY?: string;
  ZOHO_CRM_OAUTH_CLIENT_SECRET?: string;
  ZOHO_MAIL_API_CLIENT_SECRET?: string;
  ZOHO_MAIL_API_REFRESH_TOKEN?: string;
  ZOHO_SMTP_PASSWORD?: string;
  ENVIRONMENT?: string;
}

const present = (value: unknown): boolean => value !== undefined && value !== null && value !== '';

function status(state: FeatureState, missing: string[] = [], note?: string): FeatureStatus {
  return {state, enabled: state === 'available', missing, ...(note ? {note} : {})};
}

// The company fleet roles live in company.ts; listing the bindings here keeps
// the diagnostic independent from that module (and testable in isolation).
export function companyFeature(env: RuntimeEnv): FeatureStatus {
  if (env.COMPANY_OPERATIONS !== 'enabled') return status('disabled', [], 'COMPANY_OPERATIONS is not "enabled"');
  const missing = [
    !env.COMPANY_THINK && 'COMPANY_THINK',
    !env.COMPANY_PI && 'COMPANY_PI',
    !env.COMPANY_CODE && 'COMPANY_CODE',
    !env.DB && 'DB',
    !env.AI && 'AI',
    !env.CONTACT_ENC_KEY && 'CONTACT_ENC_KEY',
    !env.SESSION_SECRET && 'SESSION_SECRET',
  ].filter((v): v is string => Boolean(v));
  // The fleet degrades per role: an unbound executor blocks only its own
  // tasks (failure_code executor_unconfigured) instead of failing everything.
  if (missing.length) return status('configuration_required', missing, 'Unbound roles are blocked until their executor is configured');
  return status('available');
}

export function adminFeature(env: RuntimeEnv): FeatureStatus {
  return present(env.ADMIN_PASSKEY_HASH)
    ? status('available')
    : status('unavailable', ['ADMIN_PASSKEY_HASH'], 'Super-admin passkey gate is not configured');
}

export function sessionFeature(env: RuntimeEnv): FeatureStatus {
  return present(env.SESSION_SECRET)
    ? status('available')
    : status('unavailable', ['SESSION_SECRET'], 'Sessions cannot be signed');
}

export function contactEncryptionFeature(env: RuntimeEnv): FeatureStatus {
  return present(env.CONTACT_ENC_KEY)
    ? status('available')
    : status('unavailable', ['CONTACT_ENC_KEY'], 'PII cannot be encrypted or decrypted');
}

export function voiceMetricsFeature(env: RuntimeEnv): FeatureStatus {
  if (env.VOICE_METRICS) return status('available');
  return status('configuration_required', ['VOICE_METRICS'], 'Analytics Engine dataset is not bound; latency metrics are skipped');
}

export function audioArchiveFeature(env: RuntimeEnv): FeatureStatus {
  if (env.AUDIO_BUCKET) return status('available');
  return status('configuration_required', ['AUDIO_BUCKET'], 'R2 archive is not bound; TTS output is not stored');
}

export function backgroundQueueFeature(env: RuntimeEnv): FeatureStatus {
  return env.BACKGROUND_QUEUE
    ? status('available')
    : status('unavailable', ['BACKGROUND_QUEUE'], 'Background work cannot be queued');
}

export function durableObjectFeature(env: RuntimeEnv): FeatureStatus {
  return env.MIZAN_VOICE_AGENT
    ? status('available')
    : status('unavailable', ['MIZAN_VOICE_AGENT'], 'Voice sessions have no durable state');
}

// VOICE_DEVICE_TENANTS restricts which tenants may enroll a cellular gateway.
// An empty or malformed list is not treated as "all": enrollment falls back to
// the default tenant only (see voice-devices.ts allowedDeviceTenants).
export function deviceTenantsFeature(env: RuntimeEnv): FeatureStatus & {tenants: string[]} {
  const configured = (env.VOICE_DEVICE_TENANTS ?? '').split(',').map(v => v.trim()).filter(Boolean);
  const tenants = configured.length ? configured : ['mizan-hq'];
  const invalid = tenants.filter(t => !/^[a-z0-9][a-z0-9-]{1,62}$/u.test(t));
  if (invalid.length) return {...status('failed', [], 'Invalid tenant slug in VOICE_DEVICE_TENANTS'), tenants: ['mizan-hq']};
  if (!configured.length) return {...status('configuration_required', ['VOICE_DEVICE_TENANTS'], 'Defaults to mizan-hq only'), tenants};
  return {...status('available'), tenants};
}

export function retentionFeature(env: RuntimeEnv): FeatureStatus & {days: number} {
  const raw = env.MESSAGE_RETENTION_DAYS;
  const parsed = raw === undefined || raw === '' ? 180 : Number(raw);
  if (!Number.isInteger(parsed) || parsed < 7 || parsed > 3650) {
    return {...status('failed', [], 'MESSAGE_RETENTION_DAYS must be an integer between 7 and 3650'), days: 180};
  }
  return raw === undefined || raw === ''
    ? {...status('configuration_required', [], 'Using the 180-day default'), days: parsed}
    : {...status('available'), days: parsed};
}

export function voiceStackFeature(env: RuntimeEnv): FeatureStatus {
  const missing = [
    !env.AI && 'AI',
    !env.DEEPGRAM_API_KEY && 'DEEPGRAM_API_KEY',
    !env.PRIMARY_LLM && 'PRIMARY_LLM',
    !env.VOICE_WS_BASE && 'VOICE_WS_BASE',
  ].filter((v): v is string => Boolean(v));
  return missing.length ? status('unavailable', missing) : status('available');
}

export function telegramFeature(env: RuntimeEnv): FeatureStatus {
  const missing = [
    !env.TELEGRAM_BOT_TOKEN && 'TELEGRAM_BOT_TOKEN',
    !(env.TELEGRAM_WEBHOOK_SECRET || env.TELEGRAM_VERIFY_TOKEN) && 'TELEGRAM_WEBHOOK_SECRET',
  ].filter((v): v is string => Boolean(v));
  return missing.length ? status('configuration_required', missing) : status('available');
}

export function messengerPersonalFeature(env: RuntimeEnv): FeatureStatus {
  const value = env.MIZAN_MESSENGER_PERSONAL;
  if (value === undefined || value === '') return status('disabled', [], 'Personal Messenger is off; company routing still works');
  if (value !== 'enabled') return status('disabled');
  if (!env.SESSION_SECRET) return status('unavailable', ['SESSION_SECRET'], 'Personal messages cannot be pseudonymized or split');
  if (!env.CONTACT_ENC_KEY) return status('unavailable', ['CONTACT_ENC_KEY'], 'Personal content cannot be encrypted');
  return status('available');
}

// Telegram desktop is intentionally not an outbound channel; report it honestly.
export function hqTelegramGateFeature(env: RuntimeEnv): FeatureStatus {
  if (!present(env.TELEGRAM_BOT_TOKEN)) return status('unavailable', ['TELEGRAM_BOT_TOKEN']);
  return status('configuration_required', [], 'Owner grants are managed from the dashboard');
}

// Sanitized summary: names and states only, never secret values.
export function runtimeDiagnostics(env: RuntimeEnv): Record<string, FeatureStatus | (FeatureStatus & {tenants: string[]}) | (FeatureStatus & {days: number})> {
  return {
    session: sessionFeature(env),
    contact_encryption: contactEncryptionFeature(env),
    admin_passkey: adminFeature(env),
    company_fleet: companyFeature(env),
    voice_metrics: voiceMetricsFeature(env),
    audio_archive: audioArchiveFeature(env),
    background_queue: backgroundQueueFeature(env),
    durable_object: durableObjectFeature(env),
    device_tenants: deviceTenantsFeature(env),
    message_retention: retentionFeature(env),
    voice_stack: voiceStackFeature(env),
    telegram: telegramFeature(env),
    messenger_personal: messengerPersonalFeature(env),
    hq_telegram_gate: hqTelegramGateFeature(env),
  };
}

// Values that must never appear in a diagnostic response or a log line.
const SECRET_KEYS = ['SESSION_SECRET', 'CONTACT_ENC_KEY', 'ADMIN_PASSKEY_HASH', 'DEEPGRAM_API_KEY',
  'GOOGLE_TTS_API_KEY', 'ELEVENLABS_TTS_KEY', 'GRADIUM_API_KEY', 'KEMETONE_API_KEY', 'MIZAN_HUB_CLIENT_SECRET', 'OPENROUTER_API_KEY', 'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_VERIFY_TOKEN', 'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET',
  'COMPOSIO_API_KEY', 'ZOHO_CRM_OAUTH_CLIENT_SECRET', 'ZOHO_MAIL_API_CLIENT_SECRET', 'ZOHO_MAIL_API_REFRESH_TOKEN',
  'ZOHO_SMTP_PASSWORD'] as const;

export function redactedEnvKeys(env: RuntimeEnv): Record<string, boolean> {
  return Object.fromEntries(SECRET_KEYS.map(key => [key, present(env[key])]));
}
