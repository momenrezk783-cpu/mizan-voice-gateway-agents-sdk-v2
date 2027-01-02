// Registers the extensionless-import resolve hook for the direct-TS tests.
import { register } from 'node:module';

// Awaited so the hook is guaranteed ready before any test module is imported
// (register() returns a promise; leaving it un-awaited lets imports race the
// hook-thread bootstrap under parallel workers).
await register('./ts-resolve-hook.mjs', import.meta.url);
