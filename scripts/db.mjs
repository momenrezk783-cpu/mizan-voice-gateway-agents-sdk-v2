#!/usr/bin/env node
// Guarded D1 migration runner.
//
//   node scripts/db.mjs status   [--local|--remote]
//   node scripts/db.mjs inspect  [--local|--remote]
//   node scripts/db.mjs apply    <migration-file> [--local|--remote --production]
//   node scripts/db.mjs apply-all [--local|--remote --production]
//   node scripts/db.mjs record-applied <migration-file>... [--local|--remote --production]
//      Marks migrations that are already present in the database as applied, after
//      checking that every table they create exists there. It runs no DDL.
//
// Safety rules:
// - --local is the default target; nothing touches a remote database by accident.
// - --remote writes require both --production and MIZAN_ALLOW_PRODUCTION_MIGRATIONS=1,
//   and print the exact database name/id before executing.
// - status/inspect are read-only and may target remote without the write guard.
// - Tests and builds never invoke this script.
import {spawnSync} from 'node:child_process';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {resolve, basename} from 'node:path';

const root = resolve(import.meta.dirname, '..');
const WRANGLER = resolve(root, 'node_modules/wrangler/bin/wrangler.js');
const DB_NAME = 'mizan-portal-db';
const TRACKING = 'CREATE TABLE IF NOT EXISTS schema_migrations(version TEXT PRIMARY KEY, applied_at INTEGER NOT NULL DEFAULT (unixepoch()))';

const args = process.argv.slice(2);
const command = args.shift();
const flag = name => args.includes(name);
const local = flag('--local') || !flag('--remote');
const remote = flag('--remote');
const production = flag('--production');

const migrations = () => [
  'schema.sql',
  ...readdirSync(root).filter(f => /^migration-[\w-]+\.sql$/u.test(f))
    .sort((a, b) => {
      const n = f => { const m = f.match(/^migration-(\d+)/u); return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER; };
      return n(a) - n(b) || a.localeCompare(b);
    }),
];

function die(message) { console.error(`BLOCKED: ${message}`); process.exit(2); }

function requireWriteGuard() {
  if (!remote) return;
  if (!production) die('--remote writes require --production. Use --local for local experiments.');
  if (process.env.MIZAN_ALLOW_PRODUCTION_MIGRATIONS !== '1')
    die('production writes require MIZAN_ALLOW_PRODUCTION_MIGRATIONS=1 in the environment.');
}

function run(cmdArgs, capture = false) {
  const result = spawnSync(process.execPath, cmdArgs, {
    cwd: root, env: {...process.env, WRANGLER_SEND_METRICS: 'false'},
    stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit', encoding: 'utf8',
  });
  if (result.error) die(String(result.error.message));
  return {status: result.status ?? 2, stdout: result.stdout ?? ''};
}

function targetArgs() {
  if (remote) {
    const config = readFileSync(resolve(root, 'wrangler.toml'), 'utf8');
    const id = config.match(/database_id\s*=\s*"([^"]+)"/u)?.[1] ?? 'unknown';
    console.error(`Target: ${DB_NAME} (${id})${production ? ' [PRODUCTION CONFIRMED]' : ''}`);
  }
  return [WRANGLER, 'd1', 'execute', DB_NAME, local ? '--local' : '--remote'];
}

function exec(sqlOrFile, {file} = {}) {
  return run([...targetArgs(), ...(file ? ['--file', file] : ['--command', sqlOrFile])]).status;
}

function query(sql) {
  const {status, stdout} = run([...targetArgs(), '--json', '--command', sql], true);
  if (status !== 0) die(`query failed: ${sql.slice(0, 60)}`);
  try {
    const parsed = JSON.parse(stdout);
    const rows = Array.isArray(parsed) ? parsed.flatMap(r => r.results ?? []) : parsed.results ?? [];
    return rows;
  } catch { die('could not parse wrangler --json output'); }
}

function appliedVersions() {
  query(TRACKING);
  return new Set(query('SELECT version FROM schema_migrations').map(r => r.version));
}

function applyFile(file, applied) {
  const path = resolve(root, file);
  if (!migrations().includes(basename(path)) || !existsSync(path)) die(`${file} is not a repository migration file.`);
  if (applied?.has(file)) { console.error(`Skipping ${file} (already recorded)`); return 0; }
  console.error(`Applying ${file} (${local ? 'local' : 'remote'})`);
  const status = exec(null, {file: path});
  if (status === 0) exec(`INSERT OR IGNORE INTO schema_migrations(version) VALUES ('${file.replace(/'/gu, "''")}')`);
  return status;
}

if (!existsSync(WRANGLER)) die('Install the pinned dependencies first (node_modules/wrangler is missing).');

if (command === 'status') {
  query(TRACKING);
  const rows = query('SELECT version, applied_at FROM schema_migrations ORDER BY version');
  console.log(rows.length ? rows.map(r => `${r.version}  ${r.applied_at}`).join('\n') : '(no migrations recorded)');
  console.log('\nRepository migration files:\n' + migrations().join('\n'));
  process.exit(0);
}

if (command === 'inspect') {
  const rows = query(`SELECT type, name FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' ORDER BY type, name`);
  console.log(rows.map(r => `${r.type}\t${r.name}`).join('\n'));
  process.exit(0);
}

if (command === 'apply') {
  const file = args.find(a => !a.startsWith('--'));
  if (!file) die('apply requires a migration file, e.g. migration-028.sql');
  if (!migrations().includes(basename(resolve(root, file))) || !existsSync(resolve(root, file)))
    die(`${file} is not a repository migration file.`);
  requireWriteGuard();
  process.exit(applyFile(file, appliedVersions()));
}

if (command === 'record-applied') {
  const files = args.filter(a => !a.startsWith('--'));
  if (!files.length) die('record-applied requires at least one migration file.');
  requireWriteGuard();
  const applied = appliedVersions();
  for (const file of files) {
    const path = resolve(root, file);
    if (!migrations().includes(basename(path)) || !existsSync(path)) die(`${file} is not a repository migration file.`);
    if (applied.has(file)) continue;
    const tables = [...new Set([...readFileSync(path, 'utf8').matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+([a-z_][a-z0-9_]*)/giu)].map(m => m[1]))];
    for (const table of tables) {
      if (!query(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='${table}'`)[0]?.n)
        die(`${file} creates ${table}, which does not exist; not recording it as applied.`);
    }
    exec(`INSERT OR IGNORE INTO schema_migrations(version) VALUES ('${file.replace(/'/gu, "''")}')`);
    applied.add(file);
    console.error(`Recorded ${file} as applied (${tables.length} table(s) verified)`);
  }
  process.exit(0);
}

if (command === 'apply-all') {
  requireWriteGuard();
  const applied = appliedVersions();
  for (const file of migrations()) {
    const status = applyFile(file, applied);
    if (status !== 0) die(`${file} failed; stopping before later migrations.`);
  }
  process.exit(0);
}

console.error('Usage: node scripts/db.mjs status|inspect|apply <file>|apply-all|record-applied <file>... [--local|--remote --production]');
process.exit(2);
