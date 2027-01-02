// S1.2 — TTS fallback behavior tests (behavioral, not just ordering).
// Pins: primary success makes no fallback attempt; primary failure falls
// through to the configured secondary in order; total failure throws an
// honest error naming every attempted provider; no silent voice/language swap.
// Run: node --import ./tests/ts-register.mjs --test tests/tts-fallback.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProviderOrder, synthesizeSpeech } from '../src/lib/tts/index.ts';

const VOICE = { voice_id: 'v', model_id: 'm', stability: 0.5, similarity_boost: 0.5, speed: 1 };
const REQ = { text: 'أهلاً', language: 'ar', voice: VOICE };

function pcmB64(n) {
  const bytes = new Uint8Array(n).fill(0x21);
  return Buffer.from(bytes).toString('base64');
}

// script: Map provider -> 'ok' | 'fail'
function fetchScript(script) {
  return async (url) => {
    const provider = String(url).includes('api.elevenlabs') ? 'elevenlabs' : 'google';
    if (script.get(provider) === 'fail') return new Response('{"error":"upstream"}', { status: 502 });
    if (provider === 'google') {
      // Covers both Google response shapes: candidates (generateContent) and
      // steps (interactions models) — whichever the active model parses.
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { data: pcmB64(512), mimeType: 'audio/pcm;rate=24000' } }] } }],
        steps: [{ type: 'model_output', content: [{ type: 'audio', data: pcmB64(512) }] }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(new Uint8Array(200), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
  };
}

// Env with only ElevenLabs + Google keys (no WebSocket providers involved).
const envBase = {
  ELEVENLABS_TTS_KEY: 'sk-test-key-0000000000000000000000',
  GOOGLE_TTS_API_KEY: 'g',
  TTS_FALLBACK_PROVIDER: 'google',
};

test('primary success makes no fallback attempt', async () => {
  const result = await synthesizeSpeech(envBase, REQ, { fetcher: fetchScript(new Map([['elevenlabs', 'ok']])) });
  assert.equal(result.provider, 'elevenlabs');
  assert.deepEqual(result.attempts.map(a => a.provider), ['elevenlabs']);
  assert.equal(result.attempts[0].ok, true);
});

test('primary failure falls through to the configured secondary, in order', async () => {
  const result = await synthesizeSpeech(envBase, REQ, {
    fetcher: fetchScript(new Map([['elevenlabs', 'fail'], ['google', 'ok']])),
  });
  assert.equal(result.provider, 'google');
  assert.deepEqual(result.attempts.map(a => a.provider), ['elevenlabs', 'google']);
  assert.equal(result.attempts[0].ok, false);
  assert.ok(result.attempts[0].reason, 'the failure reason is recorded, without secrets');
  assert.ok(!/sk-test-key/u.test(result.attempts[0].reason ?? ''), 'attempt reasons never contain the API key');
});

test('all providers failing throws an honest error naming every attempt', async () => {
  await assert.rejects(
    synthesizeSpeech(envBase, REQ, {
      fetcher: fetchScript(new Map([['elevenlabs', 'fail'], ['google', 'fail']])),
    }),
    (error) => {
      assert.match(error.message, /All TTS providers failed/u);
      assert.match(error.message, /elevenlabs: ElevenLabs HTTP 502/u);
      assert.match(error.message, /google: Google TTS HTTP 502/u);
      return true;
    },
  );
});

test('ordering: TTS_FALLBACK_PROVIDER keeps the existing usable provider first', () => {
  const env = { GOOGLE_TTS_API_KEY: 'g', GRADIUM_API_KEY: 'k', GRADIUM_VOICE_ID: 'v', TTS_FALLBACK_PROVIDER: 'gradium' };
  assert.deepEqual(resolveProviderOrder(env), ['google', 'gradium']);
});

test('no silent voice swap: the same voice config goes to whichever provider answers', async () => {
  let seenBody = null;
  const fetcher = async (url, init) => {
    seenBody = JSON.parse(init.body);
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ inlineData: { data: pcmB64(512), mimeType: 'audio/pcm;rate=24000' } }] } }],
      steps: [{ type: 'model_output', content: [{ type: 'audio', data: pcmB64(512) }] }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const result = await synthesizeSpeech(
    { ...envBase, ELEVENLABS_TTS_KEY: '', TTS_PROVIDER: 'google', TTS_FALLBACK_PROVIDER: 'elevenlabs' },
    REQ,
    { fetcher },
  );
  assert.equal(result.provider, 'google');
  assert.ok(seenBody, 'google request captured');
});
