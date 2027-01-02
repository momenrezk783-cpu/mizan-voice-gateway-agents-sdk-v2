// Unit tests for the booking availability engine + pack scheduler (pure logic only — no D1).
// Run: node --test tests/booking-availability.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

// Transpile the two TypeScript sources with the repo's esbuild, then import.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bav-'));
function build(rel) {
  const out = path.join(tmp, path.basename(rel).replace(/\.ts$/, '.mjs'));
  execSync(`npx esbuild ${JSON.stringify(path.join(process.cwd(), rel))} --format=esm --outfile=${JSON.stringify(out)}`, { stdio: 'pipe' });
  return import(pathToFileURL(out).href);
}
const { parseHoursConfig, computeSlots } = await build('src/lib/booking-availability.ts');
const { isDue: schedIsDue } = await build('src/lib/report-pack-scheduler.ts');

// Cairo, summer 2027: Sunday 2027-07-04 local, UTC+02:00.
const NOW = Date.UTC(2027, 6, 4, 8, 0, 0); // 10:00 Cairo, Sunday
const TZ = 120;

const CFG = { '0': [[10, 14]], '2': [[9, 12]] }; // Sun 10-14, Tue 9-12

test('parseHoursConfig: rejects junk, keeps valid days', () => {
  assert.deepEqual(parseHoursConfig(null), {});
  assert.deepEqual(parseHoursConfig('not json'), {});
  assert.deepEqual(parseHoursConfig('{"7":[[1,2]]}'), {});
  const ok = parseHoursConfig('{"0":[[10,14],[16,18]],"6":[]}');
  assert.equal(ok['0'].length, 2);
  assert.deepEqual(ok['6'], []);
  // invalid ranges on a valid day => day kept but closed
  assert.deepEqual(parseHoursConfig('{"0":[[25,26]]}'), { '0': [] });
});

test('computeSlots: right number of slots on the right days', () => {
  const slots = computeSlots(CFG, NOW, TZ, 30, 0, new Set());
  // 15-day window (day 0..14): Sun Jul 4, 11, 18 => 8 slots × 3; Tue Jul 6, 13 => 6 × 2
  assert.equal(slots.length, 36);
  for (const s of slots) {
    const day = new Date(s.startUtcMs + TZ * 60_000).getUTCDay();
    assert.ok(day === 0 || day === 2, `slot on day ${day}`);
  }
});

test('computeSlots: lead time filters near-now slots', () => {
  const all = computeSlots(CFG, NOW, TZ, 120, 0, new Set());
  const withLead = computeSlots(CFG, NOW, TZ, 120, 180, new Set()); // 3h lead
  assert.ok(withLead.length < all.length);
});

test('computeSlots: taken slots are excluded exactly', () => {
  const first = computeSlots(CFG, NOW, TZ, 60, 0, new Set());
  assert.ok(first.length >= 2);
  const taken = new Set([first[0].startUtcMs]);
  const second = computeSlots(CFG, NOW, TZ, 60, 0, taken);
  assert.equal(second.length, first.length - 1);
  assert.ok(!second.some(s => s.startUtcMs === first[0].startUtcMs));
});

test('computeSlots: closed tenant yields nothing', () => {
  assert.equal(computeSlots({}, NOW, TZ, 30, 0, new Set()).length, 0);
});

test('computeSlots: slot display uses local time', () => {
  const slots = computeSlots({ '0': [[10, 11]] }, NOW, TZ, 60, 0, new Set());
  assert.equal(slots[0].startLocal, '2027-07-04 10:00');
});

test('scheduler isDue: cadence gating and last-run arithmetic', () => {
  const now = Date.UTC(2027, 6, 4, 8, 0, 0);
  assert.equal(schedIsDue(null, 'daily', now), true);
  assert.equal(schedIsDue(null, 'one-off', now), false);
  assert.equal(schedIsDue(null, undefined, now), false);
  const hourAgo = Math.floor((now - 3600_000) / 1000);
  assert.equal(schedIsDue(hourAgo, 'daily', now), false);
  const dayAgoPlus = Math.floor((now - 25 * 3600_000) / 1000);
  assert.equal(schedIsDue(dayAgoPlus, 'daily', now), true);
  assert.equal(schedIsDue(dayAgoPlus, 'weekly', now), false);
});
