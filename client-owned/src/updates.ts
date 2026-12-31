// ============================================================================
// Mizan client-owned deployment — signed update manifest (slice 3)
// ============================================================================
// Updates are pull-only: the vendor publishes signed release manifests; the
// client fetches, verifies and EXPLICITLY approves. There is no vendor push
// and no auto-apply. The vendor Ed25519 PUBLIC key is pinned in the client
// install (env.MIZAN_RELEASE_PUBLIC_KEY, base64 SPKI).
//
// Manifest contract (all fields required except notes):
//   { version, channel: "stable"|"beta", artifactUrl, artifactSha256,
//     migrations: [sql filenames], releasedAt, notes?, signature }
// The signature is base64(Ed25519) over the canonical JSON (recursively
// sorted keys, no whitespace) of the manifest WITHOUT the signature field.
//
// Migration policy (backward compatibility, one release): a release may carry
// at most ONE SQL migration file, and that file must be purely additive
// (CREATE [TABLE|INDEX] IF NOT EXISTS / ALTER TABLE ... ADD COLUMN), so the
// PREVIOUS release still runs against the new schema during a rollback.

import type { DBLike, FetchLike } from "./db";

export const RELEASE_CHANNELS = ["stable", "beta"] as const;
export type ReleaseChannel = (typeof RELEASE_CHANNELS)[number];

export type UpdateManifest = {
  version: string;
  channel: ReleaseChannel;
  artifactUrl: string;
  artifactSha256: string;
  migrations: string[];
  releasedAt: string;
  notes?: string;
};

export type ManifestWithSignature = UpdateManifest & { signature: string };

export type VerificationResult =
  | { ok: true; manifest: UpdateManifest }
  | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Canonical JSON + SemVer
// ---------------------------------------------------------------------------

/** Canonical JSON: recursive key sort, no whitespace — stable signing input. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** Parse a SemVer string; returns null when it is not valid SemVer. */
export function parseSemVer(version: string): { major: number; minor: number; patch: number } | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(version.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function compareSemVer(a: string, b: string): number {
  const pa = parseSemVer(a);
  const pb = parseSemVer(b);
  if (!pa || !pb) throw new Error(`invalid SemVer: ${a} / ${b}`);
  for (const key of ["major", "minor", "patch"] as const) {
    if (pa[key] !== pb[key]) return pa[key] - pb[key];
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Keys + signature verification
// ---------------------------------------------------------------------------

function base64Decode(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

/** Import a pinned vendor public key: base64 SPKI Ed25519. */
export async function importVerifyKey(publicKeyBase64Spki: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "spki",
    base64Decode(publicKeyBase64Spki.trim()),
    { name: "Ed25519" },
    false,
    ["verify"],
  );
}

/** Vendor-side helper: import a private key (base64 PKCS#8 Ed25519) to sign. */
export async function importSigningKey(privateKeyBase64Pkcs8: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "pkcs8",
    base64Decode(privateKeyBase64Pkcs8.trim()),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
}

/** Sign canonical manifest bytes with an imported private key. */
export async function signCanonical(privateKey: CryptoKey, manifestWithoutSignature: UpdateManifest): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(manifestWithoutSignature));
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, privateKey, bytes);
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

export async function sha256OfBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifyArtifactHash(artifactBytes: Uint8Array, expectedSha256: string): Promise<boolean> {
  return (await sha256OfBytes(artifactBytes)) === expectedSha256.toLowerCase();
}

// ---------------------------------------------------------------------------
// Manifest verification
// ---------------------------------------------------------------------------

function structuralChecks(manifest: ManifestWithSignature): string | null {
  if (!parseSemVer(manifest.version ?? "")) return "version must be valid SemVer";
  if (!RELEASE_CHANNELS.includes(manifest.channel)) return "channel must be stable or beta";
  if (typeof manifest.artifactUrl !== "string" || !/^https:\/\//u.test(manifest.artifactUrl)) return "artifactUrl must be an https URL";
  if (!/^[0-9a-f]{64}$/u.test(manifest.artifactSha256 ?? "")) return "artifactSha256 must be 64 hex digits";
  if (!Array.isArray(manifest.migrations) || manifest.migrations.some((m) => typeof m !== "string")) return "migrations must be an array of filenames";
  if (!/^\d{4}-\d{2}-\d{2}T/u.test(manifest.releasedAt ?? "")) return "releasedAt must be an ISO timestamp";
  if (typeof manifest.signature !== "string" || !manifest.signature) return "signature is required";
  return null;
}

/** Full verification: structure, signature over canonical bytes, hash format. */
export async function verifyManifest(
  manifest: ManifestWithSignature,
  verifyKey: CryptoKey | string,
): Promise<VerificationResult> {
  try {
    const structural = structuralChecks(manifest);
    if (structural) return { ok: false, error: structural };
    const key = typeof verifyKey === "string" ? await importVerifyKey(verifyKey) : verifyKey;
    const { signature, ...rest } = manifest;
    const bytes = new TextEncoder().encode(canonicalJson(rest));
    const signatureBytes = base64Decode(signature);
    const valid = await crypto.subtle.verify({ name: "Ed25519" }, key, signatureBytes, bytes);
    if (!valid) return { ok: false, error: "signature verification failed" };
    return { ok: true, manifest: rest };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "manifest verification failed" };
  }
}

// ---------------------------------------------------------------------------
// Migration policy (backward compatibility)
// ---------------------------------------------------------------------------

const ADDITIVE_LINE = /^\s*(CREATE\s+(TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\b|ALTER\s+TABLE\s+\S+\s+ADD\s+COLUMN\b)/iu;

/**
 * A migration is backward compatible when it is purely additive: the previous
 * release's code can still run against the new schema.
 */
export function isAdditiveMigration(sql: string): boolean {
  const lines = sql.split("\n").filter((line) => {
    const trimmed = line.trim();
    return trimmed && !trimmed.startsWith("--");
  });
  if (!lines.length) return false;
  return lines.every((line) => ADDITIVE_LINE.test(line));
}

/**
 * Manifest migration policy: at most one migration file per release (one
 * schema step), and it must be additive. `migrationContents` maps filename to
 * SQL text (the client reads them from the verified bundle).
 */
export function validateMigrations(manifest: UpdateManifest, migrationContents: Record<string, string>): { ok: boolean; error?: string } {
  if (manifest.migrations.length > 1) {
    return { ok: false, error: "at most one migration per release is allowed (backward compatibility)" };
  }
  for (const filename of manifest.migrations) {
    const sql = migrationContents[filename];
    if (sql === undefined) return { ok: false, error: `migration content missing for ${filename}` };
    if (!isAdditiveMigration(sql)) return { ok: false, error: `migration ${filename} is not purely additive (breaks rollback)` };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Apply / rollback flow (release state tracked in D1; code deploy itself is
// `wrangler deploy` run by the CLIENT — nothing here can push code anywhere).
// ---------------------------------------------------------------------------

export type ActiveRelease = {
  version: string;
  channel: ReleaseChannel;
  artifactSha256: string;
  manifest: string;
  activated_at: number;
};

export async function getActiveRelease(db: DBLike): Promise<ActiveRelease | null> {
  const row = await db
    .prepare(`SELECT version, channel, artifact_sha256, manifest, activated_at FROM release_state WHERE id = 'active'`)
    .first<ActiveRelease>();
  return row ?? null;
}

export type HealthCheck = () => Promise<{ ok: boolean; detail: string }>;

export type BackupProbe = () => Promise<{ exists: boolean; createdAt: number | null }>;

export type ApplyResult =
  | { ok: true; version: string; channel: ReleaseChannel }
  | { ok: false; stage: "verify" | "migrations" | "backup" | "health" | "promote"; error: string };

/**
 * Apply a VERIFIED manifest. Order: migrations policy → backup present when a
 * major version jumps → health check → promotion. Any failure stops promotion
 * with a client-visible error and leaves the active release untouched.
 */
export async function applyUpdate(
  db: DBLike,
  manifest: UpdateManifest,
  options: {
    migrationContents?: Record<string, string>;
    backupProbe?: BackupProbe;
    healthCheck: HealthCheck;
    runMigration?: (sql: string) => Promise<void>;
    allowBeta?: boolean;
    now?: number;
  },
): Promise<ApplyResult> {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const active = await getActiveRelease(db);

  if (active && compareSemVer(manifest.version, active.version) <= 0) {
    return { ok: false, stage: "verify", error: `candidate version ${manifest.version} is not newer than active ${active.version}` };
  }
  if (manifest.channel === "beta" && !options.allowBeta) {
    return { ok: false, stage: "verify", error: "beta channel is not opted in; set the release channel to beta opt-in first" };
  }
  if (manifest.migrations.length) {
    const policy = validateMigrations(manifest, options.migrationContents ?? {});
    if (!policy.ok) return { ok: false, stage: "migrations", error: policy.error! };
  }

  const candidate = parseSemVer(manifest.version)!;
  const majorJump = active !== null && parseSemVer(active.version)!.major < candidate.major;
  if (majorJump) {
    const backup = (await options.backupProbe?.()) ?? { exists: false, createdAt: null };
    if (!backup.exists) {
      return { ok: false, stage: "backup", error: "a major version update requires a backup inside the client account first" };
    }
  }

  const health = await options.healthCheck();
  if (!health.ok) {
    return { ok: false, stage: "health", error: `pre-promotion health check failed: ${health.detail}` };
  }

  for (const filename of manifest.migrations) {
    const sql = (options.migrationContents ?? {})[filename];
    if (sql !== undefined && options.runMigration) await options.runMigration(sql);
  }

  if (active) {
    await db
      .prepare(`UPDATE release_history SET status = 'superseded' WHERE status = 'active'`)
      .run();
    await db
      .prepare(
        `INSERT INTO release_history (id, version, channel, artifact_sha256, direction, status, detail, created_at)
         VALUES (?, ?, ?, ?, 'apply', 'active', ?, ?)`,
      )
      .bind(crypto.randomUUID(), manifest.version, manifest.channel, manifest.artifactSha256, `upgraded from ${active.version}`, now)
      .run();
  } else {
    await db
      .prepare(
        `INSERT INTO release_history (id, version, channel, artifact_sha256, direction, status, detail, created_at)
         VALUES (?, ?, ?, ?, 'apply', 'active', 'initial release', ?)`,
      )
      .bind(crypto.randomUUID(), manifest.version, manifest.channel, manifest.artifactSha256, now)
      .run();
  }
  await db
    .prepare(
      `INSERT INTO release_state (id, version, channel, artifact_sha256, manifest, activated_at) VALUES ('active', ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET version = excluded.version, channel = excluded.channel,
         artifact_sha256 = excluded.artifact_sha256, manifest = excluded.manifest, activated_at = excluded.activated_at`,
    )
    .bind(manifest.version, manifest.channel, manifest.artifactSha256, canonicalJson(manifest), now)
    .run();

  const postHealth = await options.healthCheck();
  if (!postHealth.ok) {
    // Promotion already recorded, but health regressed: surface a client-visible
    // failure and instruct rollback — never silently continue.
    await db
      .prepare(`INSERT INTO release_history (id, version, channel, artifact_sha256, direction, status, detail, created_at)
                VALUES (?, ?, ?, ?, 'apply', 'failed', ?, ?)`)
      .bind(crypto.randomUUID(), manifest.version, manifest.channel, manifest.artifactSha256, `post-promotion health failed: ${postHealth.detail}`, now)
      .run();
    return { ok: false, stage: "promote", error: `promoted to ${manifest.version} but post-promotion health failed (${postHealth.detail}); roll back` };
  }
  return { ok: true, version: manifest.version, channel: manifest.channel };
}

export type RollbackResult =
  | { ok: true; restored: string; conversationRows: number }
  | { ok: false; error: string };

/**
 * Roll back to the previous release code version. Conversation data lives in
 * D1 and is never touched by a rollback; the row count is verified before and
 * after to prove no conversation data loss.
 */
export async function rollback(db: DBLike, options: { healthCheck: HealthCheck; now?: number }): Promise<RollbackResult> {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const active = await getActiveRelease(db);
  if (!active) return { ok: false, error: "no active release recorded" };
  const previous = await db
    .prepare(
      `SELECT id, version FROM release_history WHERE direction = 'apply' AND status = 'superseded'
       ORDER BY created_at DESC LIMIT 1`,
    )
    .first<{ id: string; version: string }>();
  if (!previous) return { ok: false, error: "no previous release to roll back to" };

  const before = await db.prepare(`SELECT COUNT(*) AS n FROM conversations`).first<{ n: number }>();
  const conversationRows = Number(before?.n ?? 0);

  await db
    .prepare(`UPDATE release_history SET status = 'rolled_back' WHERE status = 'active'`)
    .run();
  await db
    .prepare(`UPDATE release_history SET status = 'active' WHERE id = ?`)
    .bind(previous.id)
    .run();
  await db
    .prepare(
      `UPDATE release_state SET version = ?, activated_at = ? WHERE id = 'active'`,
    )
    .bind(previous.version, now)
    .run();

  const after = await db.prepare(`SELECT COUNT(*) AS n FROM conversations`).first<{ n: number }>();
  if (Number(after?.n ?? 0) !== conversationRows) {
    return { ok: false, error: "conversation row count changed during rollback; investigate before retrying" };
  }
  const health = await options.healthCheck();
  if (!health.ok) return { ok: false, error: `rollback applied but health check fails: ${health.detail}` };
  return { ok: true, restored: previous.version, conversationRows };
}

/** Fetch the current manifest from the client-configured update endpoint. */
export async function fetchLatestManifest(
  env: { MIZAN_UPDATE_ENDPOINT?: string; fetchImpl?: FetchLike },
  currentChannel: ReleaseChannel = "stable",
): Promise<{ ok: boolean; manifest?: ManifestWithSignature; error?: string }> {
  const endpoint = (env.MIZAN_UPDATE_ENDPOINT ?? "").trim();
  if (!endpoint) return { ok: false, error: "MIZAN_UPDATE_ENDPOINT is not configured" };
  const doFetch = env.fetchImpl ?? fetch;
  try {
    const response = await doFetch(`${endpoint}?channel=${encodeURIComponent(currentChannel)}`, { method: "GET" });
    if (!response.ok) throw new Error(`update endpoint returned ${response.status}`);
    const body = (await response.json().catch(() => null)) as ManifestWithSignature | null;
    if (!body || typeof body !== "object") throw new Error("update endpoint returned an invalid manifest");
    return { ok: true, manifest: body };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "update endpoint unreachable" };
  }
}
