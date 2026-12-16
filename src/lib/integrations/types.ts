// Shared public types for external integration adapters and APIs.

export const INTEGRATION_PROVIDER_IDS = [
  'zoho_crm', 'zoho_desk', 'zoho_bookings', 'zoho_books', 'zoho_billing', 'zoho_mail',
  'google_drive', 'google_sheets', 'github',
  'telegram', 'whatsapp', 'facebook', 'messenger', 'instagram',
  'composio',
] as const;
export type IntegrationProviderId = typeof INTEGRATION_PROVIDER_IDS[number];

export type IntegrationAuthKind =
  | 'zoho_oauth_refresh'
  | 'oauth2_refresh'
  | 'access_token'
  | 'smtp_password'
  | 'platform_env'
  | 'bot_token'
  | 'meta_page_token'
  | 'platform_api_key'
  | 'connected_account';

export type IntegrationCategory =
  | 'crm' | 'support' | 'bookings' | 'finance' | 'mail'
  | 'files' | 'code' | 'messaging' | 'social' | 'automation';

export type IntegrationState = 'configured' | 'unavailable' | 'unverified';
export type OperationAccess = 'read' | 'write';
export type RetryPolicy = 'read_safe' | 'provider_idempotent' | 'no_auto_retry';
export type IntegrationStorage = 'existing' | 'integration_connections';

export interface IntegrationOperationDefinition {
  id: string;
  summary: string;
  access: OperationAccess;
  scopes: readonly string[];
  retry: RetryPolicy;
  /** Exact parameters accepted by the local adapter operation. */
  parameters: readonly string[];
}

export interface IntegrationProviderDefinition {
  id: IntegrationProviderId;
  label: string;
  category: IntegrationCategory;
  auth: IntegrationAuthKind;
  /** Where provider authentication lives, separate from tenant identity. */
  authOwner: 'platform_env' | 'tenant_connection' | 'existing_provider_table';
  /** True only when this integration API can save, verify and disconnect it. */
  manageable: boolean;
  storage: IntegrationStorage;
  scopes: readonly string[];
  operations: readonly IntegrationOperationDefinition[];
  /** Provider-specific setup note shown in API/docs; never a credential. */
  setup: string;
}

export interface IntegrationStatus {
  provider: IntegrationProviderId;
  label: string;
  category: IntegrationCategory;
  auth: IntegrationAuthKind;
  authOwner: IntegrationProviderDefinition['authOwner'];
  manageable: boolean;
  state: IntegrationState;
  configured: boolean;
  verified: boolean;
  verified_at: number | null;
  account_label: string | null;
  scopes: readonly string[];
  operations: readonly IntegrationOperationDefinition[];
}

export interface IntegrationReceipt {
  provider: IntegrationProviderId;
  operation: string;
  external_id: string | null;
  confirmed: true;
  replayed?: boolean;
}

export interface IntegrationOperationResult<T = unknown> {
  ok: boolean;
  provider: IntegrationProviderId;
  operation: string;
  status: 'confirmed' | 'pending' | 'failed' | 'uncertain';
  data?: T;
  receipt?: IntegrationReceipt;
  error?: { code: string; retryable: boolean };
}

export class IntegrationError extends Error {
  code: string;
  status: number;
  retryable: boolean;
  constructor(code: string, status = 502, retryable = false) {
    super(code);
    this.name = 'IntegrationError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}
