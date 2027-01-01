// Sanity check: every getElementById id referenced by client.html's INLINE
// script must exist in the markup. Ids built by concatenation
// ('page-' + name, 'rep-' + key) are verified against their full literal
// value sets instead of the prefix match.
import { readFileSync } from 'node:fs';

const html = readFileSync('public/client.html', 'utf8');
const inline = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));

const referenced = new Set();
for (const m of inline.matchAll(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)) referenced.add(m[1]);
for (const m of inline.matchAll(/showPage\(\s*['"]([a-z-]+)['"]/g)) referenced.add('page-' + m[1]);
// dynamic 'rep-' + key -> rep-completed / rep-booked / rep-abandoned
for (const m of inline.matchAll(/['"]rep-['"]\s*\+\s*key/g)) {
  for (const k of ['completed', 'booked', 'abandoned']) referenced.add('rep-' + k);
}

const declared = new Set([...html.matchAll(/\bid=["']([^"']+)["']/g)].map(m => m[1]));
const missing = [...referenced].filter(id => !declared.has(id));
console.log(`referenced ids: ${referenced.size}`);
console.log(`declared ids in markup: ${declared.size}`);
console.log(missing.length ? `MISSING (${missing.length}): ${missing.join(', ')}` : 'MISSING: none — all referenced ids exist in markup');
process.exit(missing.length ? 1 : 0);
