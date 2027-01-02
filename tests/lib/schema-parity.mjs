// Schema parity checker: derives the final table->columns model from
// schema.sql + ordered migration files, with no database runtime needed.
// Used by tests/migration-drift.test.mjs.
// Statements understood: CREATE TABLE [IF NOT EXISTS] name (cols...),
// CREATE TABLE AS/SELECT is ignored, ALTER TABLE name ADD [COLUMN] col ...
const CONSTRAINT_TOKENS = new Set([
  'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN', 'CONSTRAINT', 'KEY', 'INDEX',
]);

function stripComments(sql) {
  return sql
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

function splitStatements(sql) {
  const out = [];
  let current = '';
  let depth = 0;
  let inString = false;
  for (const char of sql) {
    if (inString) {
      current += char;
      if (char === "'") inString = false;
      continue;
    }
    if (char === "'") { inString = true; current += char; continue; }
    if (char === '(') { depth++; current += char; continue; }
    if (char === ')') { depth--; current += char; continue; }
    if (char === ';' && depth === 0) { out.push(current.trim()); current = ''; continue; }
    current += char;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function firstIdentifier(fragment) {
  const match = fragment.match(/^\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s*/u);
  return match ? match[1] : null;
}

function parseCreateColumns(parenBody) {
  const columns = [];
  for (const line of parenBody.split(',')) {
    const token = firstIdentifier(line);
    if (!token) continue;
    if (CONSTRAINT_TOKENS.has(token.toUpperCase())) continue;
    columns.push(token.toLowerCase());
  }
  return columns;
}

/** Returns { tables: {name: {columns: [...]}}, errors: [string] } */
export function deriveSchema(schemaText, migrationTexts = []) {
  const tables = {};
  const errors = [];
  const statements = [
    ...splitStatements(stripComments(schemaText)),
    ...migrationTexts.flatMap(text => splitStatements(stripComments(text))),
  ];
  for (const statement of statements) {
    const create = statement.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?([A-Za-z_][A-Za-z0-9_]*)`?\s*\(([\s\S]*)\)\s*$/iu);
    if (create) {
      const name = create[1].toLowerCase();
      const columns = parseCreateColumns(create[2]);
      tables[name] = {
        columns: [...new Set([...(tables[name]?.columns ?? []), ...columns])],
        createdIn: tables[name]?.createdIn ?? 'schema',
      };
      continue;
    }
    const alter = statement.match(/^ALTER\s+TABLE\s+`?([A-Za-z_][A-Za-z0-9_]*)`?\s+ADD\s+(?:COLUMN\s+)?`?([A-Za-z_][A-Za-z0-9_]*)`?/iu);
    if (alter) {
      const table = alter[1].toLowerCase();
      const column = alter[2].toLowerCase();
      if (!tables[table]) {
        errors.push(`ALTER TABLE ${table}: table is never created before this statement`);
        continue;
      }
      if (tables[table].columns.includes(column)) {
        errors.push(`ALTER TABLE ${table} ADD ${column}: column already exists (duplicate migration or schema drift)`);
        continue;
      }
      tables[table].columns.push(column);
    }
  }
  return { tables, errors };
}
