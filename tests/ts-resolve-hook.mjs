// Resolve hook for running the TypeScript sources directly under `node --test`.
// The source files use bundler-style extensionless relative imports; Node's ESM
// resolver needs the extension. This hook only appends .ts/.mjs/.js when the
// specifier is relative and has no extension. It does not change any module.
//
// Root cause of the historical aggregate-suite loader race (see
// reports/mizan-skills-mcp-audit.md): the previous implementation probed with
// existsSync(), which swallows filesystem errors (EMFILE/ENFILE under heavy
// parallel test workers) and returns false. The hook then fell through to the
// default resolver with the unmodified extensionless specifier, whose ENOENT
// result Node caches (cachedDefaultResolve) — so the whole child failed even
// after the FS recovered. Probing via next() with an explicit extension never
// swallows errors and cannot poison the default-resolution cache.
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('.') && !/\.[cm]?[jt]sx?$|\.json$/.test(specifier)) {
    let lastError;
    for (const ext of ['.ts', '.mjs', '.js']) {
      try {
        return await next(specifier + ext, context);
      } catch (error) {
        if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'ENOENT') throw error;
        lastError = error;
      }
    }
    // Preserve Node's original error semantics for a genuinely missing module.
    return next(specifier, context).catch(() => { throw lastError; });
  }
  return next(specifier, context);
}
