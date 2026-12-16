import { IntegrationError, type IntegrationProviderId } from '../types';
import { operationDefinition } from '../registry';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function requireRecord(value: unknown, code = 'invalid_input'): Record<string, unknown> {
  if (!isRecord(value)) throw new IntegrationError(code, 400);
  return value;
}

export function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(record).some(key => !allowed.includes(key))) throw new IntegrationError('invalid_input', 400);
}

export function secretString(value: unknown, min = 8, max = 4096): string {
  if (typeof value !== 'string' || value.length < min || value.length > max || /[\s\x00-\x1f\x7f]/u.test(value)) {
    throw new IntegrationError('invalid_credentials', 400);
  }
  return value;
}

export function tokenString(value: unknown, min = 8, max = 4096): string {
  if (typeof value !== 'string' || value.length < min || value.length > max || /[\s\x00-\x1f\x7f]/u.test(value)) {
    throw new IntegrationError('provider_token_invalid', 409);
  }
  return value;
}

export function safeId(value: unknown, pattern: RegExp, code = 'invalid_input'): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new IntegrationError(code, 400);
  return value;
}

export function optionalString(value: unknown, max: number, code = 'invalid_input'): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/u.test(value)) {
    throw new IntegrationError(code, 400);
  }
  return value;
}

export function parseJsonRecord(text: unknown, code = 'provider_rejected'): Record<string, unknown> {
  if (typeof text !== 'string' || text.length > 32768) throw new IntegrationError(code, 409);
  try {
    const value = JSON.parse(text);
    if (!isRecord(value)) throw new Error('not object');
    return value;
  } catch {
    throw new IntegrationError(code, 409);
  }
}

export function storedScopes(row: { scopes_json: string }): string[] {
  try {
    const parsed = JSON.parse(row.scopes_json);
    if (!Array.isArray(parsed) || !parsed.every(scope => typeof scope === 'string')) return [];
    return parsed;
  } catch {
    return [];
  }
}

export function assertRowScopes(row: { scopes_json: string }, required: readonly string[]): void {
  const granted = storedScopes(row);
  if (!required.every(scope => granted.includes(scope))) {
    throw new IntegrationError('insufficient_scope', 403, false);
  }
}

export function assertOperationAccess(
  provider: IntegrationProviderId, row: { scopes_json: string }, operation: string,
  access: 'read' | 'write' | 'any' = 'any',
): void {
  const definition = operationDefinition(provider, operation);
  if (!definition) throw new IntegrationError('unsupported_operation', 400);
  if (access !== 'any' && definition.access !== access) throw new IntegrationError('unsupported_operation', 400);
  assertRowScopes(row, definition.scopes);
}

export function validateParameters(operation: string, params: Record<string, unknown>, allowed: readonly string[]): void {
  if (!isRecord(params)) throw new IntegrationError('invalid_parameters', 400);
  if (Object.keys(params).some(key => !allowed.includes(key))) {
    throw new IntegrationError('invalid_parameters', 400);
  }
}

export function boundedInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new IntegrationError('invalid_parameters', 400);
  }
  return value;
}

export async function grantAccountId(provider: string, secret: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${provider}:${secret}`));
  const hex = [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `grant:${hex.slice(0, 32)}`;
}

export function sanitizeText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  return value.length > max ? value.slice(0, max) : value;
}

export function sanitizePrimitiveArray(value: unknown): (string | number | boolean | null)[] | null {
  if (!Array.isArray(value)) return null;
  const output: (string | number | boolean | null)[] = [];
  for (const item of value) {
    if (item === null || typeof item === 'number' || typeof item === 'boolean') output.push(item);
    else if (typeof item === 'string') output.push(item.slice(0, 1000));
    else return null;
  }
  return output;
}
