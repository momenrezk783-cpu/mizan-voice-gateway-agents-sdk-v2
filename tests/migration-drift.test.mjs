// S1.3 — Migration drift test.
// Compares the schema.sql + all migration-*.sql files against a committed
// snapshot (tests/fixtures/schema-parity-snapshot.json). Any edit to schema or
// migrations that changes the derived model — or an ALTER targeting a missing
// table/column — fails deterministically in CI with no database runtime.
// COVERAGE LIMITS (explicit): the snapshot covers TABLES and their COLUMNS
// only. It does NOT cover: CREATE INDEX statements, triggers, views, CHECK /
// UNIQUE / FOREIGN KEY constraint bodies, seed data, or statement text —
// those need a separate guard if they ever become a drift vector.
// Also proves it FAILS on intentional synthetic drift.
// Run: node --import ./tests/ts-register.mjs --test tests/migration-drift.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveSchema } from './lib/schema-parity.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const schemaText = readFileSync(join(ROOT, 'schema.sql'), 'utf8');
const migrationFiles = readdirSync(ROOT)
  .filter(name => /^migration-\d+\.sql$/u.test(name))
  .sort();
const migrationTexts = migrationFiles.map(name => readFileSync(join(ROOT, name), 'utf8'));

const SNAP_PATH = join(ROOT, 'tests/fixtures/schema-parity-snapshot.json');

function modelOf(schema, migrations) {
  const { tables, errors } = deriveSchema(schema, migrations);
  if (errors.length) return { tables, errors };
  const clean = {};
  for (const [name, t] of Object.entries(tables).sort()) clean[name] = { columns: [...t.columns].sort() };
  return { tables: clean, errors };
}

test('every migration file is covered in numeric order', () => {
  assert.ok(migrationFiles.length >= 50, `expected >=50 migrations, found ${migrationFiles.length}`);
  // numeric order check
  const nums = migrationFiles.map(f => Number(f.match(/\d+/u)[0]));
  assert.deepEqual(nums, nums.slice().sort((a, b) => a - b), 'migration files must sort numerically');
});

test('schema.sql + migrations match the committed parity snapshot', () => {
  const { tables, errors } = modelOf(schemaText, migrationTexts);
  assert.deepEqual(errors, [], `structural drift in schema/migrations: ${errors.join('; ')}`);
  const snapshot = JSON.parse(readFileSync(SNAP_PATH, 'utf8'));
  assert.deepEqual(
    tables,
    snapshot.tables,
    'schema.sql or migration-*.sql drifted from the committed snapshot. If intentional, regenerate tests/fixtures/schema-parity-snapshot.json deliberately.',
  );
});

test('the checker FAILS on intentional synthetic drift (negative fixture)', () => {
  // Fixture A: an ALTER against a table that schema never creates.
  const { errors: missingTable } = deriveSchema(
    'CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY);',
    ["ALTER TABLE ghost_table ADD COLUMN x TEXT;"],
  );
  assert.ok(missingTable.some(e => /ghost_table/u.test(e)), 'ALTER on a missing table must be flagged');

  // Fixture B: a duplicate column add (schema already has it, migration re-adds).
  const { errors: duplicateColumn } = deriveSchema(
    'CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, slug TEXT NOT NULL);',
    ["ALTER TABLE tenants ADD COLUMN slug TEXT DEFAULT '';"],
  );
  assert.ok(duplicateColumn.some(e => /already exists/u.test(e)), 'duplicate ADD COLUMN must be flagged');

  // Fixture C: a clean additive pair passes with no errors (the sane path).
  const clean = deriveSchema(
    'CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY);',
    ["ALTER TABLE tenants ADD COLUMN industry TEXT NOT NULL DEFAULT 'general';"],
  );
  assert.deepEqual(clean.errors, []);
  assert.deepEqual(clean.tables.tenants.columns, ['id', 'industry']);
});

test('snapshot is stable against reruns and its generator matches reality', () => {
  // Regenerate the model twice; assert determinism (same input, same output).
  const a = modelOf(schemaText, migrationTexts);
  const b = modelOf(schemaText, migrationTexts);
  assert.deepEqual(a, b);
  // And that the snapshot on disk equals exactly what the generator produces
  // (regeneration instructions live in the snapshot header).
  const snapshot = JSON.parse(readFileSync(SNAP_PATH, 'utf8'));
  assert.equal(snapshot.generated_from, `schema.sql + ${migrationFiles.length} migrations (sorted)`);
});
