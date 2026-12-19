// Focused verification for KemeTone text shaping and provider protocol.
// Run: node --import ./tests/ts-register.mjs --test tests/kemetone-provider.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { shapeKemetoneText } from '../src/lib/tts/kemetone-text.ts';
import {
  KEMETONE_BASE_URL,
  kemetoneCanSpeak,
  streamKemetoneSpeech,
  warmKemetone,
} from '../src/lib/tts/kemetone.ts';
import { WAV_HEADER_BYTES } from '../src/lib/tts/wav.ts';

const KEY = 'kemetone-test-key';
const OK_HEADERS = {
  'content-type': 'application/octet-stream',
  'x-audio-sample-rate': '24000',
  'x-audio-channels': '1',
  'x-audio-format': 'pcm_s16le',
};

test('shapeKemetoneText removes invisible controls and tatweel and is idempotent', () => {
  const raw = '  أَهْ\u0640ـلاً\u200F   بيك\n\nالنهارده  ';
  const shaped = shapeKemetoneText(raw);
  assert.equal(shaped, 'أَهْلاً بيك النهارده');
  assert.equal(shapeKemetoneText(shaped), shaped);
});

test('shapeKemetoneText puts shadda before harakat so espeak keeps the vowel', () => {
  // A fatha entered before shadda is reordered to shadda + fatha.
  assert.equal(shapeKemetoneText('مَ\u0651'), 'م\u0651َ');
  assert.equal(shapeKemetoneText('مّ'), 'مّ');
  assert.equal(shapeKemetoneText('مَ\u0651'), shapeKemetoneText(shapeKemetoneText('مَ\u0651')));
});

test('kemetoneCanSpeak uses shaped length and preserves the original reply', () => {
  const reply = ` ${'ا'.repeat(178)}ـ  `;
  assert.equal(reply.length > 180, true);
  assert.equal(shapeKemetoneText(reply).length, 178);
  assert.equal(kemetoneCanSpeak(reply, 'ar'), true);
  assert.equal(kemetoneCanSpeak('أهلا CRM', 'ar'), false);
  assert.equal(kemetoneCanSpeak('رقم 123', 'ar'), false);
  assert.equal(kemetoneCanSpeak('hello', 'ar'), false);
});

test('kemetoneCanSpeak rejects a punctuation segment over 180 characters', () => {
  assert.equal(kemetoneCanSpeak('ا'.repeat(180), 'ar'), true);
  assert.equal(kemetoneCanSpeak('ا'.repeat(181), 'ar'), false);
  assert.equal(kemetoneCanSpeak(`${'ا'.repeat(180)}. ${'ا'.repeat(180)}`, 'ar'), true);
  assert.equal(kemetoneCanSpeak(`${'ا'.repeat(181)}. أهلا`, 'ar'), false);
  assert.equal(kemetoneCanSpeak(`${'ا'.repeat(180)}، ${'ا'.repeat(181)}`, 'ar'), false);
});

test('streamKemetoneSpeech sends the shaped text and wraps PCM packets', async () => {
  let request;
  const audio = [];
  const pcm = new Uint8Array(12000).fill(1);
  const fetcher = async (url, init) => {
    request = { url, init };
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(pcm.subarray(0, 3));
        controller.enqueue(pcm.subarray(3));
        controller.close();
      },
    }), { status: 200, headers: OK_HEADERS });
  };
  const stats = await streamKemetoneSpeech(
    ' أهلا\u200F  بيك ', KEY,
    { firstAudioTimeoutMs: 2000, timeoutMs: 5000, baseUrl: 'https://voice.example/' },
    (wav) => audio.push(new Uint8Array(wav)),
    fetcher
  );
  assert.equal(stats.bytes, 12000);
  assert.equal(stats.chunks, 3);
  assert.equal(request.url, 'https://voice.example/v1/tts');
  assert.equal(JSON.parse(request.init.body).text, 'أهلا بيك');
  assert.equal(request.init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(audio.reduce((sum, frame) => sum + frame.length - WAV_HEADER_BYTES, 0), 12000);
  assert.equal(audio[0].length, WAV_HEADER_BYTES + 2);
});

test('streamKemetoneSpeech refuses shaped text that is not speakable', async () => {
  let called = false;
  await assert.rejects(
    () => streamKemetoneSpeech('أهلا 123', KEY, { firstAudioTimeoutMs: 1000, timeoutMs: 2000 }, () => {}, async () => {
      called = true;
      throw new Error('should not request');
    }),
    /unavailable for this text/
  );
  assert.equal(called, false);
});

test('warmKemetone uses the configured base URL', async () => {
  let url;
  await warmKemetone({ baseUrl: 'https://voice.example/', fetcher: async (input) => { url = String(input); return new Response('ok'); } });
  assert.equal(url, 'https://voice.example/health');
  assert.equal(KEMETONE_BASE_URL.includes('.development.catalystappsail.com'), true);
});
