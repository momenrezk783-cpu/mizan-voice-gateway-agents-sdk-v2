// A microphone that has stopped sending looks exactly like a microphone that cannot hear.
//
// The call page's audio-worklet handler drops every frame while `agentTalking` is true, and
// `agentTalking` is built from `performance.now() < playbackResumeAt`. Both sides of that
// comparison therefore have to be on the same clock.
//
// performance.now() counts milliseconds since the page loaded, so a value of a few thousand.
// Date.now() counts milliseconds since 1970, so about 1.7e12. Writing a Date.now() value into
// playbackResumeAt makes the comparison true for the rest of the page's life: the microphone
// goes silent the moment the first reply finishes playing and never recovers, and the wave
// bars stop moving because the level meter sits after that return.
//
// That regression shipped once. This test is what stops it shipping again.
import fs from 'node:fs';
import assert from 'node:assert';

const src = fs.readFileSync('src/index.ts', 'utf8');

const handler = src.match(/const agentTalking=([^;]+);/);
assert.ok(handler, 'the microphone frame handler must still build agentTalking');
assert.match(
  handler[1],
  /now\s*<\s*playbackResumeAt/,
  'agentTalking must still gate the microphone on playbackResumeAt',
);
assert.match(
  src,
  /const now=performance\.now\(\);/,
  'the frame handler must measure time with performance.now()',
);

// Capture each write up to the end of its statement. The capture must NOT stop
// at ')': the regression writes "Date.now()+120", and a capture cut at the
// parenthesis sees only "Date.now(" — a value the check below can never match,
// so the guard would silently pass on the very bug it exists to catch.
const writes = [...src.matchAll(/playbackResumeAt\s*=\s*([^;,]+)/g)].map((m) => m[1].trim());
assert.ok(writes.length > 0, 'playbackResumeAt must be written somewhere');

for (const value of writes) {
  assert.ok(
    !/Date\.now\b/.test(value),
    'playbackResumeAt is compared against performance.now(), so it must be written from the ' +
      `same clock; found "playbackResumeAt=${value}"`,
  );
}
