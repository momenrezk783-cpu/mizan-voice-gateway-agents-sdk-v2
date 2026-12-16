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

const CRM_WRITE = ['ZohoCRM.modules.leads.CREATE', 'ZohoCRM.modules.leads.UPDATE', 'ZohoCRM.modules.contacts.CREATE', 'ZohoCRM.modules.contacts.UPDATE'] as const;
const CRM_READ = ['ZohoCRM.modules.leads.READ', 'ZohoCRM.modules.contacts.READ', 'ZohoCRM.org.READ'] as const;
const DESK_WRITE = ['Desk.tickets.CREATE', 'Desk.contacts.CREATE', 'Desk.organizations.READ'] as const;
const DESK_READ = ['Desk.tickets.READ', 'Desk.organizations.READ'] as const;
const BOOKINGS_SCOPE = ['zohobookings.data.CREATE'] as const;
const BILLING_SCOPE = ['ZohoSubscriptions.invoices.CREATE', 'ZohoSubscriptions.customers.READ'] as const;
const GOOGLE_DRIVE_SCOPE = ['https://www.googleapis.com/auth/drive.metadata.readonly'] as const;
const GOOGLE_SHEETS_SCOPE = ['https://www.googleapis.com/auth/spreadsheets.readonly'] as const;
const GITHUB_ACCOUNT_SCOPE = ['account:read'] as const;
const GITHUB_REPO_SCOPE = ['repository.metadata:read'] as const;
const GITHUB_ISSUES_SCOPE = ['repository.issues:read'] as const;
const INSTAGRAM_SCOPE = ['instagram_business_basic'] as const;
const COMPOSIO_SCOPE = ['tools:execute:allowlisted'] as const;

const definitions: IntegrationProviderDefinition[] = [
  {
    id: 'zoho_crm', label: 'Zoho CRM', category: 'crm', auth: 'zoho_oauth_refresh',
    authOwner: 'existing_provider_table', manageable: false, storage: 'existing',
    scopes: [...CRM_WRITE, ...CRM_READ],
    operations: [
      op('crm.contact.export', 'Export a confirmed call contact and request summary to Leads or Contacts by unique external ID.', 'write', CRM_WRITE, 'no_auto_retry', ['session_id']),
      op('crm.contact.reconcile', 'Read back one CRM record to confirm a pending export.', 'read', CRM_READ, 'read_safe', ['session_id', 'external_id']),
    ],
    setup: 'Managed by the platform administrator in the existing Zoho CRM connection flow (organization scope verification required).',
  },
  {
    id: 'zoho_desk', label: 'Zoho Desk', category: 'support', auth: 'zoho_oauth_refresh',
    authOwner: 'existing_provider_table', manageable: false, storage: 'existing',
    scopes: [...DESK_WRITE, ...DESK_READ],
    operations: [
      op('desk.ticket.export', 'Create a ticket and contact for a confirmed call request.', 'write', DESK_WRITE, 'no_auto_retry', ['session_id']),
      op('desk.ticket.reconcile', 'Read back one ticket to confirm a pending export.', 'read', DESK_READ, 'read_safe', ['session_id', 'external_id']),
    ],
    setup: 'Managed in the existing Zoho Desk connection flow with organization and department IDs.',
  },
  {
    id: 'zoho_bookings', label: 'Zoho Bookings', category: 'bookings', auth: 'zoho_oauth_refresh',
    authOwner: 'existing_provider_table', manageable: false, storage: 'existing',
    scopes: BOOKINGS_SCOPE,
    operations: [
      op('bookings.availability.read', 'Read available booking slots for a date.', 'read', BOOKINGS_SCOPE, 'read_safe', ['date']),
      op('bookings.appointment.create', 'Create a booking through the guarded calendar booking path.', 'write', BOOKINGS_SCOPE, 'no_auto_retry', ['date', 'time', 'service_id', 'staff_id']),
    ],
    setup: 'Managed in the existing Zoho Bookings connection flow with service and staff IDs.',
  },
  {
    id: 'zoho_billing', label: 'Zoho Billing', category: 'finance', auth: 'zoho_oauth_refresh',
    authOwner: 'existing_provider_table', manageable: false, storage: 'existing',
    scopes: BILLING_SCOPE,
    operations: [
      op('billing.customer.read', 'Verify the configured invoice customer during reviewed approval.', 'read', ['ZohoSubscriptions.customers.READ'], 'read_safe', ['session_id']),
      op('billing.invoice.create', 'Create an invoice only after explicit admin review approval.', 'write', ['ZohoSubscriptions.invoices.CREATE'], 'no_auto_retry', ['session_id']),
      op('billing.invoice.send', 'Email an approved invoice to the confirmed contact.', 'write', ['ZohoSubscriptions.invoices.CREATE'], 'no_auto_retry', ['session_id']),
    ],
    setup: 'Managed in the existing Zoho Billing connection flow with organization ID and per-tenant customer/item grants.',
  },
  {
    id: 'zoho_mail', label: 'Zoho Mail', category: 'mail', auth: 'platform_env',
    authOwner: 'platform_env', manageable: false, storage: 'existing',
    scopes: ['ZohoMail.messages.CREATE'],
    operations: [
      op('mail.send', 'Send a plain-text business email through the configured SMTP or gated Mail API transport.', 'write', ['ZohoMail.messages.CREATE'], 'no_auto_retry', ['to', 'subject', 'text']),
    ],
    setup: 'Configured by Worker secrets: ZOHO_SMTP_USER, ZOHO_SMTP_PASSWORD and ZOHO_MAIL_FROM (SMTP), or ZOHO_MAIL_API_CLIENT_ID, ZOHO_MAIL_API_CLIENT_SECRET, ZOHO_MAIL_API_REFRESH_TOKEN and ZOHO_MAIL_API_REGION (Mail API with preview/production delivery gates).',
  },
  {
    id: 'zoho_books', label: 'Zoho Books', category: 'finance', auth: 'zoho_oauth_refresh',
    authOwner: 'tenant_connection', manageable: true, storage: 'integration_connections',
    scopes: ['ZohoBooks.invoices.READ', 'ZohoBooks.contacts.READ'],
    operations: [
      op('invoices.list', 'List invoices in the configured Zoho Books organization.', 'read', ['ZohoBooks.invoices.READ'], 'read_safe', ['page', 'per_page']),
      op('invoices.get', 'Read one invoice by numeric ID.', 'read', ['ZohoBooks.invoices.READ'], 'read_safe', ['invoice_id']),
      op('contacts.list', 'List contacts in the configured Zoho Books organization.', 'read', ['ZohoBooks.contacts.READ'], 'read_safe', ['page', 'per_page']),
    ],
    setup: 'Read-only. Provide region (us, eu, in, au, jp, ca), numeric org_id and OAuth refresh credentials (client_id, client_secret, refresh_token) for that Zoho Books organization. No invoice, payment or contact writes are implemented.',
  },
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
