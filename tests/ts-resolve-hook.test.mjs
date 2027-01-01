// S1.1 — deterministic regression tests for the TS resolve hook.
// Pins the contract that broke under parallel `node --test` runs:
//   1. extensionless relative TS imports resolve;
//   2. a genuinely missing extensionless import still fails loudly
//      (ERR_MODULE_NOT_FOUND — never swallowed);
//   3. parallel fresh processes importing the heaviest extensionless chains
//      all succeed — the conditions under which the old existsSync() probe
//      intermittently poisoned Node's default-resolution cache
//      (see reports/mizan-skills-mcp-audit.md §S1.1).
// Run: node --import ./tests/ts-register.mjs --test tests/ts-resolve-hook.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, rmSync } from 'node:fs';

const TESTS_DIR = new URL('.', import.meta.url).pathname;
const ROOT = new URL('..', import.meta.url).pathname;
const CHILD = join(TESTS_DIR, '_hook-race-child.mjs');
import { join } from 'node:path';

test('extensionless relative import resolves through the hook', async () => {
  // central-auth.ts imports './auth' (extensionless) — exercises the hook.
  const mod = await import('../src/lib/central-auth.ts');
  assert.ok(mod, 'module graph containing extensionless imports loaded');
});

test('a genuinely missing extensionless import still throws ERR_MODULE_NOT_FOUND', async () => {
  await assert.rejects(
    () => import('../src/lib/__definitely_missing_module__.ts').then(() => null),
    (error) => error?.code === 'ERR_MODULE_NOT_FOUND',
  );
});

test('parallel fresh processes all resolve the extensionless graph (race regression)', () => {
  // Each child is a fresh Node process with the hook registered, importing the
  // deepest extensionless chains observed in the historical failure
  // (central-auth, artifacts/delivery, business-core, company, channels).
  const childScript = `
import { register } from 'node:module';
await register(new URL('./ts-resolve-hook.mjs', import.meta.url));
const targets = [
  '../src/lib/central-auth.ts',
  '../src/lib/artifacts/delivery.ts',
  '../src/lib/business-core.ts',
  '../src/lib/company.ts',
  '../client-owned/src/channels.ts',
];
for (const target of targets) await import(target);
console.log('OK');
`;
  writeFileSync(CHILD, childScript);
  try {
    const children = [];
    for (let i = 0; i < 12; i++) {
      children.push(spawnSync(process.execPath, [CHILD], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 }));
    }
    const failures = children.filter(c => c.status !== 0 || !c.stdout.includes('OK'));
    for (const f of failures.slice(0, 3)) console.error(f.stderr?.slice(0, 400));
    assert.equal(failures.length, 0, `all ${children.length} parallel children must resolve the extensionless graph`);
  } finally {
    rmSync(CHILD, { force: true });
  }
});
