// Focused verification for the ElevenLabs TTS provider: the HTTP /stream path
// for every model except eleven_v4_turbo, which stays on the dialogue WebSocket.
// Run: node --import ./tests/ts-register.mjs --test tests/elevenlabs-provider.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { streamElevenLabsSpeech } from '../src/lib/tts/elevenlabs.ts';
import { WAV_HEADER_BYTES } from '../src/lib/tts/wav.ts';

const KEY = 'eleven-test-key-0123456789abcdef0123456789abcdef';

const config = (overrides = {}) => ({
  voice_id: 'voice-id',
  model_id: 'eleven_flash_v2_5',
  stability: 0.5,
  similarity_boost: 0.75,
  speed: 1,
  ...overrides,
});

function streamResponse(chunks, { status = 200 } = {}) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  }), { status });
}

class FakeSocket {
  constructor() {
    this.sent = [];
    this.listeners = new Map();
  }
  accept() {}
  send(data) { this.sent.push(JSON.parse(data)); }
  close() {}
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  emit(type, event = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  message(payload) { this.emit('message', { data: JSON.stringify(payload) }); }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// ---------------------------------------------------------------------------
// HTTP streaming path
// ---------------------------------------------------------------------------

test('streams PCM from the HTTP /stream endpoint as WAV packets', async () => {
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push({ url, init });
    return streamResponse([[...Array(64).keys()], Array.from({ length: 64 }, (_, i) => i + 64)]);
  };
  const audio = [];
  const stats = await streamElevenLabsSpeech(
    'نص عربي.', KEY, config(), 'ar', 2000,
    (wav) => audio.push(new Uint8Array(wav)), fetcher,
  );

  assert.equal(requests.length, 1);
  const url = new URL(requests[0].url);
  assert.equal(url.pathname, '/v1/text-to-speech/voice-id/stream');
  assert.equal(url.searchParams.get('output_format'), 'pcm_24000');
  assert.equal(url.searchParams.get('language_code'), 'ar');
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.headers['xi-api-key'], KEY);
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.model_id, 'eleven_flash_v2_5');
  assert.equal(body.voice_settings.stability, 0.5);
  assert.equal(body.voice_settings.similarity_boost, 0.75);

  assert.equal(stats.bytes, 128);
  assert.equal(stats.chunks, 2);
  assert.equal(audio.length, 2);
  assert.equal(new TextDecoder().decode(audio[0].slice(0, 4)), 'RIFF');
  assert.equal(audio[0].length, WAV_HEADER_BYTES + 64);
  assert.deepEqual([...audio[0].slice(WAV_HEADER_BYTES)], [...Array(64).keys()]);
  assert.deepEqual([...audio[1].slice(WAV_HEADER_BYTES)], Array.from({ length: 64 }, (_, i) => i + 64));
});

test('an odd trailing byte is carried into the next packet', async () => {
  const first = Uint8Array.from({ length: 9601 }, (_, i) => i % 256);
  const fetcher = async () => streamResponse([first, [7]]);
  let last = null;
  const stats = await streamElevenLabsSpeech(
    'نص.', KEY, config(), 'ar', 2000,
    (wav) => { last = new Uint8Array(wav); }, fetcher,
  );
  assert.equal(stats.bytes, 9602);
  assert.equal(stats.chunks, 2);
  assert.deepEqual([...last.slice(WAV_HEADER_BYTES)], [first[9600], 7]);
});

test('language_code is left out for models that do not accept it', async () => {
  const urls = [];
  const fetcher = async (url) => {
    urls.push(url);
    return streamResponse([[1, 2]]);
  };
  await assert.rejects(
    streamElevenLabsSpeech('نص.', KEY, config({ model_id: 'eleven_multilingual_v2' }), 'ar', 2000, () => {}, fetcher),
    /Incomplete audio/,
  );
  const url = new URL(urls[0]);
  assert.equal(url.searchParams.get('language_code'), null);
  assert.equal(url.searchParams.get('output_format'), 'pcm_24000');
});

test('abort cancels the HTTP stream', async () => {
  const controller = new AbortController();
  const fetcher = async (url, init) => new Response(new ReadableStream({
    start(stream) { init.signal.addEventListener('abort', () => stream.error(init.signal.reason)); },
  }));
  const promise = streamElevenLabsSpeech('نص.', KEY, config(), 'ar', 2000, () => {}, fetcher, controller.signal);
  await tick();
  controller.abort();
  await assert.rejects(promise, /cancelled/);
});

test('a stalled HTTP stream hits the first-audio deadline', async () => {
  const fetcher = async (url, init) => new Response(new ReadableStream({
    start(stream) { init.signal.addEventListener('abort', () => stream.error(init.signal.reason)); },
  }));
  await assert.rejects(
    streamElevenLabsSpeech('نص.', KEY, config(), 'ar', 20, () => {}, fetcher),
    /first audio/,
  );
});

test('an HTTP error is credential-free', async () => {
  const fetcher = async () => new Response('invalid key ' + KEY, { status: 402 });
  await assert.rejects(
    streamElevenLabsSpeech('نص.', KEY, config(), 'ar', 2000, () => {}, fetcher),
    (error) => {
      assert.match(error.message, /HTTP 402/);
      assert.ok(!error.message.includes(KEY));
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Dialogue WebSocket path
// ---------------------------------------------------------------------------

test('eleven_v4_turbo still uses the dialogue WebSocket', async () => {
  const socket = new FakeSocket();
  const urls = [];
  const fetcher = async (url) => {
    urls.push(url);
    return { status: 101, webSocket: socket, body: null };
  };
  const audio = [];
  const promise = streamElevenLabsSpeech(
    'نص.', KEY, config({ model_id: 'eleven_v4_turbo' }), 'ar', 2000,
    (wav) => audio.push(new Uint8Array(wav)), fetcher,
  );
  await tick();
  assert.match(urls[0], /text-to-dialogue\/stream-input/);
  assert.equal(socket.sent.length, 2);

  socket.message({ audio: Buffer.from([...Array(128).keys()]).toString('base64'), is_final: true });
  const stats = await promise;
  assert.equal(stats.bytes, 128);
  assert.equal(stats.chunks, 1);
  assert.equal(audio.length, 1);
});
