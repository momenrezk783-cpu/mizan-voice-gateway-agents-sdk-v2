// Safe provider HTTP helper: bounded, redirect-free, no provider body leaks,
// retries only read-safe requests. Synthetic data only.
import assert from 'node:assert/strict';
import test from 'node:test';
import {bundleModule} from './security-helpers.mjs';

const {providerJson} = await bundleModule('src/lib/integrations/http.ts');

const jsonResponse = (body, status = 200, headers = {}) => new Response(
  typeof body === 'string' ? body : JSON.stringify(body), {status, headers},
);

test('blocked redirect never reaches the location target', async () => {
  let calls = 0;
  await assert.rejects(
    () => providerJson('https://api.example.test/items', {
      retry: 'no_auto_retry',
      fetcher: async () => { calls += 1; return new Response(null, {status: 302, headers: {location: 'https://evil.example/'}}); },
    }),
    err => err.code === 'provider_redirect_blocked' && err.retryable === false,
  );
  assert.equal(calls, 1);
});

test('timeout aborts the request and maps to a retryable timeout code', async () => {
  let aborted = false;
  const pending = providerJson('https://api.example.test/slow', {
    retry: 'no_auto_retry', timeoutMs: 15,
    fetcher: (_url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
    }),
  });
  await assert.rejects(() => pending, err => err.code === 'provider_timeout' && err.retryable === true);
  assert.equal(aborted, true);
});

test('oversized provider response is rejected without buffering unbounded data', async () => {
  const huge = JSON.stringify({data: 'x'.repeat(4096)});
  await assert.rejects(
    () => providerJson('https://api.example.test/huge', {
      retry: 'no_auto_retry', maxBytes: 128,
      fetcher: async () => jsonResponse(huge),
    }),
    err => err.code === 'provider_response_too_large' && err.retryable === false,
  );
});

test('HTTP status mapping never leaks provider bodies', async () => {
  const cases = [
    [429, 'provider_rate_limited', true],
    [503, 'provider_unavailable', true],
    [401, 'provider_auth_rejected', false],
    [400, 'provider_rejected', false],
  ];
  for (const [status, code, retryable] of cases) {
    await assert.rejects(
      () => providerJson('https://api.example.test/gate', {
        retry: 'no_auto_retry',
        fetcher: async () => jsonResponse({error: 'SUPER_SECRET_PROVIDER_BODY'}, status),
      }),
      err => {
        assert.equal(err.code, code);
        assert.equal(err.retryable, retryable);
        assert.equal(String(err.message).includes('SUPER_SECRET_PROVIDER_BODY'), false);
        return true;
      },
    );
  }
});

test('GET retries once on transient failure but writes are never auto-retried', async () => {
  let getCalls = 0;
  const data = await providerJson('https://api.example.test/items', {
    retryDelayMs: 1,
    fetcher: async () => {
      getCalls += 1;
      if (getCalls === 1) throw new Error('socket reset');
      return jsonResponse({ok: true});
    },
  });
  assert.deepEqual(data, {ok: true});
  assert.equal(getCalls, 2);

  let postCalls = 0;
  await assert.rejects(
    () => providerJson('https://api.example.test/items', {
      method: 'POST', body: '{}', retry: 'read_safe', retryDelayMs: 1,
      fetcher: async () => { postCalls += 1; return jsonResponse({}, 500); },
    }),
    err => err.code === 'provider_unavailable' && err.retryable === true,
  );
  assert.equal(postCalls, 1);
});

test('invalid JSON and non-https URLs fail closed', async () => {
  await assert.rejects(
    () => providerJson('https://api.example.test/bad', {
      retry: 'no_auto_retry', fetcher: async () => new Response('not-json', {status: 200}),
    }),
    err => err.code === 'provider_invalid_response',
  );
  await assert.rejects(
    () => providerJson('http://api.example.test/insecure', {fetcher: async () => jsonResponse({})}),
    err => err.code === 'invalid_provider_url',
  );
});
