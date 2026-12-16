#!/usr/bin/env node
// Provision one Mizan tenant from a versioned profile.
//
//   node scripts/provision-tenant.mjs <profile.json> --sqlite <db> [--init-schema] [--dry-run]
//   node scripts/provision-tenant.mjs <profile.json> --local|--remote --production [--dry-run]
//
// The SQLite target is an isolated development database (the same adapter the
// tests use) for environments where Wrangler cannot run. The Wrangler target is
// the real D1 path; remote writes require --production and
// MIZAN_ALLOW_PRODUCTION_MIGRATIONS=1, exactly like scripts/db.mjs.
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {build as bundleSource} from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = name => args.includes(name);
const valueOf = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const profilePath = resolve(root, args.find((arg, index) => !arg.startsWith('--') && args[index - 1] !== '--sqlite') ?? 'tenants/knowledge-center-mansoura/profile.json');
const sqlitePath = valueOf('--sqlite');
const dryRun = flag('--dry-run');
const remote = flag('--remote');
const production = flag('--production');

const fail = message => { console.error('BLOCKED: ' + message); process.exit(2); };
if (remote) {
  if (!production) fail('--remote writes require --production.');
  if (process.env.MIZAN_ALLOW_PRODUCTION_MIGRATIONS !== '1') fail('production writes require MIZAN_ALLOW_PRODUCTION_MIGRATIONS=1.');
}
if (!existsSync(profilePath)) fail(`${profilePath} is missing.`);

const bundle = await bundleSource({
  entryPoints: [join(root, 'src/lib/tenant-provisioning.ts')],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  parseTenantProfile, provisionTenant, provisionTenantStatements, statementsToSql,
} = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

const profile = parseTenantProfile(JSON.parse(readFileSync(profilePath, 'utf8')));
const statements = provisionTenantStatements(profile);
console.log(`Tenant profile: ${profile.slug} (${profile.name})`);
console.log(`Statements: ${statements.length} (${profile.knowledge.filter(entry => entry.status === 'verified').length} verified knowledge entries, ${profile.knowledge.filter(entry => entry.status !== 'verified').length} pending skipped)`);

if (dryRun) {
  console.log(statementsToSql(statements));
  process.exit(0);
}

if (sqlitePath) {
  const {DatabaseSync} = await import('node:sqlite');
  const db = new DatabaseSync(resolve(sqlitePath));
  if (flag('--init-schema')) {
    db.exec(readFileSync(join(root, 'schema.sql'), 'utf8'));
    for (const file of readdirSync(root).filter(name => /^migration-[\w-]+\.sql$/u.test(name)).sort()) {
      db.exec(readFileSync(join(root, file), 'utf8'));
    }
  }
  const d1 = {
    prepare(sql) {
      let bound = [];
      const statement = () => db.prepare(sql);
      return {
        bind(...values) { bound = values; return this; },
        async first() { return statement().get(...bound) ?? null; },
        async all() { return {results: statement().all(...bound)}; },
        async run() { const result = statement().run(...bound); return {meta: {changes: result.changes}}; },
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const report = await provisionTenant(d1, profile);
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

const wrangler = join(root, 'node_modules/wrangler/bin/wrangler.js');
if (!existsSync(wrangler)) fail('Install the pinned dependencies first (node_modules/wrangler is missing).');
const directory = mkdtempSync(join(tmpdir(), 'mizan-tenant-'));
const file = join(directory, 'provision.sql');
try {
  writeFileSync(file, statementsToSql(statements));
  const target = remote ? '--remote' : '--local';
  if (remote) {
    const config = readFileSync(join(root, 'wrangler.toml'), 'utf8');
    console.log(`Target: mizan-portal-db (${config.match(/database_id\s*=\s*"([^"]+)"/u)?.[1] ?? 'unknown'}) [PRODUCTION CONFIRMED]`);
  }
  const result = spawnSync(process.execPath, [wrangler, 'd1', 'execute', 'mizan-portal-db', target, '--file', file], {
    cwd: root, env: {...process.env, WRANGLER_SEND_METRICS: 'false'}, stdio: 'inherit',
  });
  process.exitCode = result.status ?? 2;
} finally {
  rmSync(directory, {recursive: true, force: true});
}
