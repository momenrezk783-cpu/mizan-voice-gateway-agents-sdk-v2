// ============================================================================
// Mizan client-owned deployment — license activation + cache (slice 3)
// ============================================================================
// The ONLY vendor-facing outbound call in the client runtime besides the
// update-manifest check. The payload is an EXACT allowlist of four fields;
// anything extra is stripped, and a missing required field rejects the call.
//
// The license result is cached in D1 (license_state) so a vendor outage never
// interrupts messaging: when the license endpoint is unreachable the cached
// state is used verbatim. Entitlement expiry never disables the core product —
// it only gates optional, non-messaging services (see licenseAllowsOptional).
//
// Endpoint: env.MIZAN_LICENSE_ENDPOINT (client-configured, vendor-operated).
// No license key or installation identifier is logged.

import type { DBLike } from "./db";

export const LICENSE_FIELDS = [
  "license_key",
  "installation_id",
  "product_version",
  "release_channel",
] as const;

export type LicenseFieldName = (typeof LICENSE_FIELDS)[number];

export type LicensePayload = {
  license_key: string;
  installation_id: string;
  product_version: string;
  release_channel: string;
};

export type LicenseState = {
  licensed: boolean;
  expires_at: number | null;
  checked_at: number | null;
  last_error: string;
};

export type LicenseResult =
  | { ok: true; state: LicenseState; cached: boolean }
  | { ok: false; error: string };

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Build the outbound license payload with a strict allowlist. Extra fields are
 * stripped; a missing or empty required field throws. The returned object has
 * EXACTLY the four allowed keys, in allowlist order.
 */
export function buildLicensePayload(input: Record<string, unknown>): LicensePayload {
  const payload = {} as Record<LicenseFieldName, string>;
  for (const field of LICENSE_FIELDS) {
    const value = input[field];
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`license payload missing required field: ${field}`);
    }
    payload[field] = value.trim();
  }
  return payload;
}

/** Read the cached license state from D1 (never calls the vendor). */
export async function getLicenseState(db: DBLike): Promise<LicenseState> {
  const row = await db
    .prepare(`SELECT licensed, expires_at, checked_at, last_error FROM license_state WHERE id = 'license'`)
    .first<{ licensed: number; expires_at: number | null; checked_at: number | null; last_error: string }>();
  if (!row) {
    // Unknown state: core messaging runs regardless; optional services stay
    // off until the first successful activation.
    return { licensed: false, expires_at: null, checked_at: null, last_error: "never_checked" };
  }
  return {
    licensed: row.licensed === 1,
    expires_at: row.expires_at,
    checked_at: row.checked_at,
    last_error: row.last_error ?? "",
  };
}

async function writeLicenseState(db: DBLike, state: LicenseState): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      `INSERT INTO license_state (id, licensed, expires_at, checked_at, last_error) VALUES ('license', ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET licensed = excluded.licensed, expires_at = excluded.expires_at,
         checked_at = excluded.checked_at, last_error = excluded.last_error`,
    )
    .bind(state.licensed ? 1 : 0, state.expires_at, state.checked_at ?? now, state.last_error)
    .run();
}

/**
 * Attempt a license activation/refresh against the vendor license endpoint.
 * On ANY network or response failure the previously cached state is kept and
 * reported as `cached: true` — the vendor being down never turns messaging off
 * and never wipes the cache.
 */
export async function refreshLicense(
  env: { DB: DBLike; MIZAN_LICENSE_ENDPOINT?: string; fetchImpl?: FetchLike },
  input: Record<string, unknown>,
): Promise<LicenseResult> {
  const endpoint = (env.MIZAN_LICENSE_ENDPOINT ?? "").trim();
  if (!endpoint) {
    return { ok: false, error: "MIZAN_LICENSE_ENDPOINT is not configured" };
  }
  let payload: LicensePayload;
  try {
    payload = buildLicensePayload(input);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "invalid license payload" };
  }
  const doFetch = env.fetchImpl ?? fetch;
  try {
    const response = await doFetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error(`license endpoint returned ${response.status}`);
    const body = (await response.json().catch(() => null)) as { licensed?: unknown; expires_at?: unknown } | null;
    if (!body || typeof body.licensed !== "boolean") throw new Error("license endpoint returned an invalid response");
    const expiresAt = typeof body.expires_at === "number" ? body.expires_at : null;
    const state: LicenseState = { licensed: body.licensed, expires_at: expiresAt, checked_at: Math.floor(Date.now() / 1000), last_error: "" };
    await writeLicenseState(env.DB, state);
    return { ok: true, state, cached: false };
  } catch (error) {
    // Vendor unreachable: keep and reuse the cached state. Core messaging is
    // unaffected either way.
    const cached = await getLicenseState(env.DB);
    const message = error instanceof Error ? error.message : "license endpoint unreachable";
    await writeLicenseState(env.DB, { ...cached, last_error: message });
    return { ok: true, state: cached, cached: true };
  }
}

/** Is the installation currently licensed? Reads cache only; never calls out. */
export async function isLicensed(db: Parameters<typeof getLicenseState>[0]): Promise<boolean> {
  return (await getLicenseState(db)).licensed;
}

/**
 * Optional-service gate (e.g. AI replies beyond a grace window). Entitlement
 * expiry NEVER disables the core messaging product; this only gates extras.
 */
export async function licenseAllowsOptional(db: Parameters<typeof getLicenseState>[0], now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const state = await getLicenseState(db);
  if (!state.licensed) return false;
  if (state.expires_at === null) return true;
  return now <= state.expires_at;
}

/** Non-sensitive license summary for dashboards/diagnostics (no license key). */
export function licenseSummary(state: LicenseState, now = Math.floor(Date.now() / 1000)): {
  licensed: boolean;
  expired: boolean;
  expiresAt: number | null;
  checkedAt: number | null;
  lastError: string;
} {
  return {
    licensed: state.licensed,
    expired: state.licensed && state.expires_at !== null && now > state.expires_at,
    expiresAt: state.expires_at,
    checkedAt: state.checked_at,
    lastError: state.last_error,
  };
}
