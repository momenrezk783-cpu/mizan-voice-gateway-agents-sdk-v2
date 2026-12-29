// Static registry of external providers, their implemented operations and
// least-privilege scopes. Nothing here reads credentials or makes requests.
import {
  INTEGRATION_PROVIDER_IDS,
  type IntegrationOperationDefinition,
  type IntegrationProviderDefinition,
  type IntegrationProviderId,
} from './types';

const op = (
  id: string, summary: string, access: IntegrationOperationDefinition['access'],
  scopes: readonly string[], retry: IntegrationOperationDefinition['retry'], parameters: readonly string[],
): IntegrationOperationDefinition => ({ id, summary, access, scopes, retry, parameters });

const GOOGLE_DRIVE_SCOPE = ['https://www.googleapis.com/auth/drive.metadata.readonly'] as const;
const GOOGLE_SHEETS_SCOPE = ['https://www.googleapis.com/auth/spreadsheets.readonly'] as const;
const GITHUB_ACCOUNT_SCOPE = ['account:read'] as const;
const GITHUB_REPO_SCOPE = ['repository.metadata:read'] as const;
const GITHUB_ISSUES_SCOPE = ['repository.issues:read'] as const;
const INSTAGRAM_SCOPE = ['instagram_business_basic'] as const;
const COMPOSIO_SCOPE = ['tools:execute:allowlisted'] as const;

const definitions: IntegrationProviderDefinition[] = [
  {
    id: 'google_drive', label: 'Google Drive', category: 'files', auth: 'oauth2_refresh',
    authOwner: 'tenant_connection', manageable: true, storage: 'integration_connections',
    scopes: GOOGLE_DRIVE_SCOPE,
    operations: [
      op('about.get', 'Read authenticated user and storage metadata.', 'read', GOOGLE_DRIVE_SCOPE, 'read_safe', []),
      op('files.list', 'List non-trashed Drive file metadata.', 'read', GOOGLE_DRIVE_SCOPE, 'read_safe', ['pageSize']),
      op('files.get', 'Read metadata for one Drive file.', 'read', GOOGLE_DRIVE_SCOPE, 'read_safe', ['fileId']),
    ],
    setup: 'Read-only metadata scope. Provide OAuth client_id, client_secret and refresh_token for the Google account grant; tokens are refreshed server-side and cached encrypted.',
  },
  {
    id: 'google_sheets', label: 'Google Sheets', category: 'files', auth: 'oauth2_refresh',
    authOwner: 'tenant_connection', manageable: true, storage: 'integration_connections',
    scopes: GOOGLE_SHEETS_SCOPE,
    operations: [
      op('spreadsheets.get', 'Read spreadsheet metadata.', 'read', GOOGLE_SHEETS_SCOPE, 'read_safe', ['spreadsheetId']),
      op('values.get', 'Read cell values from one A1 range.', 'read', GOOGLE_SHEETS_SCOPE, 'read_safe', ['spreadsheetId', 'range']),
    ],
    setup: 'Read-only spreadsheets scope. Provide OAuth client_id, client_secret and refresh_token; no cell writes are implemented.',
  },
  {
    id: 'github', label: 'GitHub', category: 'code', auth: 'access_token',
    authOwner: 'tenant_connection', manageable: true, storage: 'integration_connections',
    scopes: [...GITHUB_ACCOUNT_SCOPE, ...GITHUB_REPO_SCOPE, ...GITHUB_ISSUES_SCOPE],
    operations: [
      op('user.get', 'Read the authenticated GitHub account.', 'read', GITHUB_ACCOUNT_SCOPE, 'read_safe', []),
      op('repo.get', 'Read repository metadata.', 'read', [...GITHUB_REPO_SCOPE], 'read_safe', ['owner', 'repo']),
      op('issues.list', 'List repository issues.', 'read', [...GITHUB_REPO_SCOPE, ...GITHUB_ISSUES_SCOPE], 'read_safe', ['owner', 'repo', 'state']),
    ],
    setup: 'Read-only fine-grained personal access token with metadata read (and issues read for issue listing). Token is sent only in the Authorization header.',
  },
  {
    id: 'telegram', label: 'Telegram', category: 'messaging', auth: 'bot_token',
    authOwner: 'existing_provider_table', manageable: false, storage: 'existing',
    scopes: ['bot:send_message'],
    operations: [
      op('message.send', 'Send an owner-authorized Telegram message through the platform bot.', 'write', ['bot:send_message'], 'no_auto_retry', ['chat_id', 'text']),
    ],
    setup: 'Platform bot token (TELEGRAM_BOT_TOKEN) plus webhook secret/link managed through the existing Telegram integration flow.',
  },
  {
    id: 'whatsapp', label: 'WhatsApp', category: 'messaging', auth: 'meta_page_token',
    authOwner: 'existing_provider_table', manageable: false, storage: 'existing',
    scopes: ['whatsapp_business_messaging'],
    operations: [
      op('message.send_reviewed_reply', 'Send a reviewed reply to an existing WhatsApp conversation.', 'write', ['whatsapp_business_messaging'], 'no_auto_retry', ['to', 'text']),
    ],
    setup: 'Meta WhatsApp Business credentials and connected channel managed in the existing customer messaging settings.',
  },
  {
    id: 'facebook', label: 'Facebook Page', category: 'social', auth: 'meta_page_token',
    authOwner: 'existing_provider_table', manageable: false, storage: 'existing',
    scopes: ['pages_manage_posts', 'pages_read_engagement'],
    operations: [
      op('page.get', 'Verify the connected Page token and read Page identity fields during setup.', 'read', ['pages_read_engagement'], 'read_safe', ['page_id']),
      op('page.post.publish', 'Publish an approved content task to the connected Facebook Page.', 'write', ['pages_manage_posts'], 'no_auto_retry', ['page_id', 'message']),
    ],
    setup: 'Connect a Page access token in the existing company page settings; publishing stays gated by COMPANY_OPERATIONS.',
  },
  {
    id: 'messenger', label: 'Messenger', category: 'messaging', auth: 'meta_page_token',
    authOwner: 'existing_provider_table', manageable: false, storage: 'existing',
    scopes: ['pages_messaging'],
    operations: [
      op('message.send_reviewed_reply', 'Send a reviewed reply to an existing Messenger conversation.', 'write', ['pages_messaging'], 'no_auto_retry', ['to', 'text']),
    ],
    setup: 'Meta Page connection managed in the existing customer messaging settings.',
  },
  {
    id: 'instagram', label: 'Instagram', category: 'social', auth: 'meta_page_token',
    authOwner: 'tenant_connection', manageable: true, storage: 'integration_connections',
    scopes: INSTAGRAM_SCOPE,
    operations: [
      op('account.read', 'Read the authenticated Instagram business account profile.', 'read', INSTAGRAM_SCOPE, 'read_safe', []),
      op('media.list', 'List recent media metadata for the account.', 'read', INSTAGRAM_SCOPE, 'read_safe', ['limit']),
    ],
    setup: 'Read-only Instagram business token with instagram_business_basic. No publishing operations are implemented.',
  },
  {
    id: 'composio', label: 'Composio', category: 'automation', auth: 'connected_account',
    authOwner: 'tenant_connection', manageable: true, storage: 'integration_connections',
    scopes: COMPOSIO_SCOPE,
    operations: [
      op('tool.execute', 'Execute one allowlisted Composio tool for the tenant connected account with a durable idempotency claim.', 'write', COMPOSIO_SCOPE, 'no_auto_retry', ['tool_slug', 'arguments', 'idempotency_key']),
    ],
    setup: 'Set Worker secret COMPOSIO_API_KEY and comma-separated COMPOSIO_ALLOWED_TOOLS. Save the tenant connected account ID (ca_...). Tool execution requires an Idempotency-Key header and never automatically retries ambiguous outcomes.',
  },
];

const registry = new Map<string, IntegrationProviderDefinition>(definitions.map(entry => [entry.id, entry]));

if (registry.size !== INTEGRATION_PROVIDER_IDS.length || !INTEGRATION_PROVIDER_IDS.every(id => registry.has(id))) {
  throw new Error('Integration registry does not match provider catalog');
}

export const INTEGRATION_PROVIDERS: readonly IntegrationProviderDefinition[] = Object.freeze(definitions);

export function isIntegrationProviderId(value: unknown): value is IntegrationProviderId {
  return typeof value === 'string' && registry.has(value);
}

export function getIntegrationProvider(id: string): IntegrationProviderDefinition | undefined {
  return registry.get(id);
}

export function providerScopes(id: IntegrationProviderId): readonly string[] {
  const provider = registry.get(id);
  if (!provider) throw new Error('Unknown integration provider');
  return provider.scopes;
}

export function operationScopes(id: string, operationId: string): readonly string[] | null {
  const provider = registry.get(id);
  const operation = provider?.operations.find(item => item.id === operationId);
  return operation ? operation.scopes : null;
}

export function operationDefinition(id: string, operationId: string): IntegrationOperationDefinition | null {
  const provider = registry.get(id);
  return provider?.operations.find(item => item.id === operationId) ?? null;
}
