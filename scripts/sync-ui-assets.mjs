// Regenerate the served embedded assets from public/ so editing a dashboard actually changes production responses.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '..');
const mappings = [
  ['/learning', 'public/learning.html', 'text/html; charset=utf-8'],
  ['/learning.html', 'public/learning.html', 'text/html; charset=utf-8'],
  ['/js/learning-review.js', 'public/js/learning-review.js', 'application/javascript; charset=utf-8'],
  ['/company.html', 'public/company.html', 'text/html; charset=utf-8'],
  ['/js/company.js', 'public/js/company.js', 'application/javascript; charset=utf-8'],
  ['/', 'public/index.html', 'text/html; charset=utf-8'],
  ['/about', 'public/about.html', 'text/html; charset=utf-8'],
  ['/about.html', 'public/about.html', 'text/html; charset=utf-8'],
  ['/css/site.css', 'public/css/site.css', 'text/css; charset=utf-8'],
  ['/css/landing.css', 'public/css/landing.css', 'text/css; charset=utf-8'],
  ['/css/call-lobby.css', 'public/css/call-lobby.css', 'text/css; charset=utf-8'],
  ['/js/landing.js', 'public/js/landing.js', 'application/javascript; charset=utf-8'],
  ['/js/call-lobby.js', 'public/js/call-lobby.js', 'application/javascript; charset=utf-8'],
  ['/js/qrcode-generator.js', 'public/js/qrcode-generator.js', 'application/javascript; charset=utf-8'],
  ['/js/quote-form.js', 'public/js/quote-form.js', 'application/javascript; charset=utf-8'],
  ['/js/private-contact-ui.js', 'public/js/private-contact-ui.js', 'application/javascript; charset=utf-8'],
  ['/js/admin-quotes.js', 'public/js/admin-quotes.js', 'application/javascript; charset=utf-8'],
  ['/index.html', 'public/index.html', 'text/html; charset=utf-8'],
  ['/login', 'public/login.html', 'text/html; charset=utf-8'],
  ['/login.html', 'public/login.html', 'text/html; charset=utf-8'],
  ['/signup', 'public/signup.html', 'text/html; charset=utf-8'],
  ['/checkout/return', 'public/signup.html', 'text/html; charset=utf-8'],
  ['/reset-password', 'public/reset-password.html', 'text/html; charset=utf-8'],
  ['/js/account.js', 'public/js/account.js', 'application/javascript; charset=utf-8'],
  ['/js/product-portal.js', 'public/js/product-portal.js', 'application/javascript; charset=utf-8'],
  ['/client', 'public/client.html', 'text/html; charset=utf-8'],
  ['/support', 'public/support.html', 'text/html; charset=utf-8'],
  ['/support.html', 'public/support.html', 'text/html; charset=utf-8'],
  ['/client.html', 'public/client.html', 'text/html; charset=utf-8'],
  ['/dashboard', 'public/dashboard.html', 'text/html; charset=utf-8'],
  ['/dashboard.html', 'public/dashboard.html', 'text/html; charset=utf-8'],
  ['/search', 'public/search.html', 'text/html; charset=utf-8'],
  ['/search.html', 'public/search.html', 'text/html; charset=utf-8'],
  ['/css/dashboard.css', 'public/css/dashboard.css', 'text/css; charset=utf-8'],
  ['/css/workspace.css', 'public/css/workspace.css', 'text/css; charset=utf-8'],
  ['/js/workspace.js', 'public/js/workspace.js', 'application/javascript; charset=utf-8'],
  ['/js/workspace-executions.js', 'public/js/workspace-executions.js', 'application/javascript; charset=utf-8'],
  ['/workspace', 'public/workspace.html', 'text/html; charset=utf-8'],
  ['/workspace.html', 'public/workspace.html', 'text/html; charset=utf-8'],
  ['/css/workspace-app.css', 'public/css/workspace-app.css', 'text/css; charset=utf-8'],
  ['/js/workspace-app.js', 'public/js/workspace-app.js', 'application/javascript; charset=utf-8'],
  ['/css/voice.css', 'public/css/voice.css', 'text/css; charset=utf-8'],
  ['/css/call-button.css', 'public/css/call-button.css', 'text/css; charset=utf-8'],
  ['/js/onboarding.js', 'public/js/onboarding.js', 'application/javascript; charset=utf-8'],
  ['/js/search-ui.js', 'public/js/search-ui.js', 'application/javascript; charset=utf-8'],
];
const assets = Object.fromEntries(mappings.map(([url, file, type]) => [url, { body: readFileSync(resolve(root, file), 'utf8'), contentType: type }]));
const result = '// Generated from public/ by npm run assets:sync. Do not edit by hand.\n' +
  'export const EMBEDDED_UI_ASSETS: Record<string, { body: string; contentType: string }> = ' + JSON.stringify(assets, null, 2) + ';\n';
const target = resolve(root, 'src/lib/ui-assets.ts');
if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8') !== result) { console.error('Embedded UI assets out of sync. Run npm run assets:sync'); process.exitCode = 1; }
  else console.log('Embedded UI assets match public/.');
} else { writeFileSync(target, result); console.log('Embedded UI assets synchronized.'); }
