// Bounded provider HTTP for external integration adapters.
// - never follows redirects
// - bounded timeout and response size
// - never surfaces provider response bodies or transport messages
// - automatic retry only for read-safe GET/HEAD requests
import { IntegrationError, type RetryPolicy } from './types';

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_RETRY_DELAY_MS = 150;
const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface ProviderRequestOptions extends Omit<RequestInit, 'redirect' | 'signal' | 'fetcher'> {
  timeoutMs?: number;
  maxBytes?: number;
  retry?: RetryPolicy;
  retryDelayMs?: number;
  fetcher?: typeof fetch;
}

function cancelBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // ignore
  }
}

function mapHttpError(response: Response): IntegrationError {
  const status = response.status;
  if (status === 401 || status === 403) return new IntegrationError('provider_auth_rejected', 409, false);
  if (status === 429) return new IntegrationError('provider_rate_limited', 502, true);
  if (status >= 500) return new IntegrationError('provider_unavailable', 502, true);
  return new IntegrationError('provider_rejected', 502, false);
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new IntegrationError('provider_invalid_response', 502, false);
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new IntegrationError('provider_response_too_large', 502, false);
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (size === 0) throw new IntegrationError('provider_invalid_response', 502, false);
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(merged));
  } catch {
    throw new IntegrationError('provider_invalid_response', 502, false);
  }
}

function normalizeRetry(value: unknown): RetryPolicy {
  if (value === 'no_auto_retry' || value === 'provider_idempotent' || value === 'read_safe') return value;
  return 'read_safe';
}

/**
 * Perform a bounded provider request and parse a JSON body.
 * URL and headers must be built by trusted adapter code; auth belongs in headers.
 */
export async function providerJson<T = unknown>(url: string, options: ProviderRequestOptions = {}): Promise<T> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new IntegrationError('invalid_provider_url', 400, false);
  }
  if (parsed.protocol !== 'https:') throw new IntegrationError('invalid_provider_url', 400, false);

  const method = (options.method ?? 'GET').toUpperCase();
  const timeoutMs = Math.min(Math.max(Math.trunc(options.timeoutMs ?? DEFAULT_TIMEOUT_MS), 1), 30000);
  const maxBytes = Math.min(Math.max(Math.trunc(options.maxBytes ?? DEFAULT_MAX_BYTES), 1), MAX_RESPONSE_BYTES);
  const retry = normalizeRetry(options.retry);
  const retryDelayMs = Math.min(Math.max(Math.trunc(options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS), 0), 2000);
  const fetcher = options.fetcher ?? fetch;
  const readSafe = (method === 'GET' || method === 'HEAD') && retry !== 'no_auto_retry';
  const maxAttempts = readSafe ? 2 : 1;

  const init: RequestInit = {
    method,
    headers: options.headers === undefined ? undefined : new Headers(options.headers),
    body: options.body,
    cache: options.cache,
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new IntegrationError('provider_timeout', 502, true));
      }, timeoutMs);
    });
    try {
      const attemptPromise = (async () => {
        const response = await fetcher(parsed.toString(), { ...init, redirect: 'manual', signal: controller.signal });
        if ((response.type as string) === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
          cancelBody(response);
          throw new IntegrationError('provider_redirect_blocked', 502, false);
        }
        if (!response.ok) {
          try {
            const mapped = mapHttpError(response);
            cancelBody(response);
            throw mapped;
          } catch (error) {
            cancelBody(response);
            throw error;
          }
        }
        return await readBoundedJson(response, maxBytes) as T;
      })();
      return await Promise.race([attemptPromise, timeoutPromise]);
    } catch (error) {
      let mapped: IntegrationError;
      if (error instanceof IntegrationError) {
        mapped = error;
      } else if (controller.signal.aborted || (error as { name?: string })?.name === 'AbortError'
        || (error as { name?: string })?.name === 'TimeoutError') {
        mapped = new IntegrationError('provider_timeout', 502, true);
      } else {
        mapped = new IntegrationError('provider_network', 502, true);
      }
      if (!mapped.retryable || attempt >= maxAttempts) throw mapped;
      if (retryDelayMs > 0) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  throw new IntegrationError('provider_unavailable', 502, true);
}
