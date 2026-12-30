// ============================================================================
// Mizan client-owned deployment — minimal D1 shape (slice 3 refactor)
// ============================================================================
// One structural type for "what the client runtime actually needs from D1".
// The real D1Database binding satisfies it structurally, and the test harness
// provides the same shape over node:sqlite. Every client-owned module takes
// this shape instead of the full D1Database so slice modules compose without
// cast noise.

export type StmtLike = {
  bind(...values: unknown[]): StmtLike;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
};

export type DBLike = {
  prepare(sql: string): StmtLike;
};

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
