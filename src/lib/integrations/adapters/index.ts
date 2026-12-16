// Adapter map for the six providers managed by integration_connections.
import { IntegrationError, type IntegrationProviderId } from '../types';
import { zohoBooksAdapter } from './zoho-books';
import { googleAdapters } from './google';
import { githubAdapter } from './github';
import { instagramAdapter } from './instagram';
import { composioAdapter } from './composio';
import type { AdapterEnv, TenantAdapter } from './types';

export * from './types';

const adapters: Record<string, TenantAdapter> = {
  zoho_books: zohoBooksAdapter,
  google_drive: googleAdapters.google_drive,
  google_sheets: googleAdapters.google_sheets,
  github: githubAdapter,
  instagram: instagramAdapter,
  composio: composioAdapter,
};

export function getTenantAdapter(provider: IntegrationProviderId | string): TenantAdapter {
  const adapter = adapters[provider];
  if (!adapter) throw new IntegrationError('provider_not_manageable', 409);
  return adapter;
}

export function manageableProviderIds(): string[] {
  return Object.keys(adapters);
}

export type { AdapterEnv };
