#!/usr/bin/env node
// Read-only, sanitized configuration check for wrangler.toml.
// Reports feature states and missing bindings; never prints secret values.
import {readFileSync} from 'node:fs';
import {runtimeDiagnostics} from '../src/lib/runtime-config.ts';

const text = readFileSync('wrangler.toml', 'utf8');
const vars = {};
let inVars = false;
for (const line of text.split('\n')) {
  const t = line.trim();
  if (t.startsWith('[')) { inVars = t === '[vars]'; continue; }
  if (!inVars || !t || t.startsWith('#')) continue;
  const m = t.match(/^([A-Z0-9_]+)\s*=\s*"([^"]*)"/u);
  if (m) vars[m[1]] = m[2];
}
// Comments describe disabled blocks; only active lines count.
const active = text.split('\n').filter(line => !line.trim().startsWith('#')).join('\n');
const hasBinding = name => new RegExp(`binding\\s*=\\s*"${name}"`, 'u').test(active);
const env = {
  ...vars,
  DB: hasBinding('DB') ? {} : undefined,
  AI: hasBinding('AI') ? {} : undefined,
  ASSETS: hasBinding('ASSETS') ? {} : undefined,
  TENANT_CONFIG: hasBinding('TENANT_CONFIG') ? {} : undefined,
  BACKGROUND_QUEUE: hasBinding('BACKGROUND_QUEUE') ? {} : undefined,
  MIZAN_VOICE_AGENT: /name\s*=\s*"MIZAN_VOICE_AGENT"/u.test(active) ? {} : undefined,
  AUDIO_BUCKET: hasBinding('AUDIO_BUCKET') ? {} : undefined,
  VOICE_METRICS: hasBinding('VOICE_METRICS') ? {} : undefined,
  COMPANY_THINK: /name\s*=\s*"COMPANY_THINK"/u.test(active) ? {} : undefined,
  COMPANY_PI: /name\s*=\s*"COMPANY_PI"/u.test(active) ? {} : undefined,
  COMPANY_CODE: /name\s*=\s*"COMPANY_CODE"/u.test(active) ? {} : undefined,
  // Secrets are supplied at runtime (`wrangler secret`), never in this file.
  SESSION_SECRET: undefined,
  CONTACT_ENC_KEY: undefined,
  ADMIN_PASSKEY_HASH: undefined,
};

const diagnostics = runtimeDiagnostics(env);
console.log(JSON.stringify(diagnostics, null, 2));
console.log('\nSecrets (SESSION_SECRET, CONTACT_ENC_KEY, ADMIN_PASSKEY_HASH, provider keys) are runtime-only and are not inspected here.');

const invalid = ['device_tenants', 'message_retention'].filter(key => diagnostics[key].state === 'failed');
if (invalid.length) {
  console.error(`\nInvalid configuration: ${invalid.join(', ')}`);
  process.exit(2);
}
