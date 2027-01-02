// ============================================================================
// Booking availability engine — src/lib/booking-availability.ts
// ============================================================================
// The missing piece between "a booking request" (booking_operations) and an
// ACTUAL confirmed appointment. Pure slot computation lives here so it is fully
// unit-testable; DB access is a thin layer at the bottom.
//
// Rules (kept deliberately boring):
//  * Weekly hours config is plain JSON: { "0": [[h1,h2],...], "6": [] , ... }
//    keys = weekday index as Date.getUTCDay() (0=Sunday), value = list of
//    [startHour, endHour] in LOCAL tenant time (24h float hours allowed .5).
//    Empty/missing day = closed. A day spanning midnight is NOT supported
//    (endHour must be > startHour) — model it as two ranges or reject.
//  * Slots are computed in LOCAL time then converted to UTC epoch using the
//    tenant timezone offset supplied by the caller (D1 has no tz data; the
//    caller passes minutes offset, default +120 for Africa/Cairo without DST).
//  * A slot is available if: inside working hours, in the future, respects
//    slotMinutes granularity, and not already taken (booked slots passed in).
//  * reserveSlot() relies on UNIQUE(tenant_slug, slot_start) — the atomic
//    guarantee lives in the database, never in a read-then-write check.

export type HoursConfig = Record<string, Array<[number, number]>>;

export interface AvailabilityEnv {
  DB: D1Database;
}

const DAY_MS = 86_400_000;

export function parseHoursConfig(raw: string | null | undefined): HoursConfig {
  if (!raw) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return {}; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const out: HoursConfig = {};
  for (const [day, ranges] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[0-6]$/.test(day) || !Array.isArray(ranges)) continue;
    const clean: Array<[number, number]> = [];
    for (const r of ranges) {
      if (!Array.isArray(r) || r.length !== 2) continue;
      const [a, b] = r as unknown[];
      if (typeof a !== 'number' || typeof b !== 'number') continue;
      if (!(a >= 0 && b <= 24 && b > a)) continue;
      clean.push([a, b]);
    }
    out[day] = clean;
  }
  return out;
}

/** UTC epoch ms of local midnight for a local Y/M/D relative to tzOffsetMin. */
function localMidnightUtcMs(y: number, m: number, d: number, tzOffsetMin: number): number {
  return Date.UTC(y, m - 1, d) - tzOffsetMin * 60_000;
}

export interface Slot {
  startUtcMs: number;
  startLocal: string; // "YYYY-MM-DD HH:MM" local, for display
}

/**
 * Compute open slots for the next `daysAhead` days.
 * @param config parsed weekly hours
 * @param nowMs current time (UTC ms)
 * @param tzOffsetMin tenant timezone offset from UTC in minutes (Cairo = 120)
 * @param slotMinutes slot granularity (e.g. 30 or 60)
 * @param leadMinutes minimum lead time before a bookable slot
 * @param takenUtcMs slot starts already booked (UTC ms), matched exactly
 */
export function computeSlots(
  config: HoursConfig,
  nowMs: number,
  tzOffsetMin: number,
  slotMinutes: number,
  leadMinutes: number,
  takenUtcMs: ReadonlySet<number>,
  daysAhead = 14,
): Slot[] {
  if (!(slotMinutes >= 5 && slotMinutes <= 240)) return [];
  if (!(leadMinutes >= 0 && leadMinutes <= DAY_MS)) return [];
  const slots: Slot[] = [];
  const localNow = new Date(nowMs + tzOffsetMin * 60_000);
  const minStart = nowMs + leadMinutes * 60_000;
  for (let dayOffset = 0; dayOffset <= daysAhead; dayOffset++) {
    const dayStart = new Date(localNow.getTime() + dayOffset * DAY_MS);
    dayStart.setUTCHours(0, 0, 0, 0);
    const y = dayStart.getUTCFullYear(), m = dayStart.getUTCMonth() + 1, d = dayStart.getUTCDate();
    const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const ranges = config[String(weekday)] ?? [];
    const midnight = localMidnightUtcMs(y, m, d, tzOffsetMin);
    for (const [fromH, toH] of ranges) {
      for (let t = fromH * 60; t + slotMinutes <= toH * 60 + 1e-9; t += slotMinutes) {
        const startUtcMs = midnight + t * 60_000;
        if (startUtcMs < minStart) continue;
        if (takenUtcMs.has(startUtcMs)) continue;
        const local = new Date(startUtcMs + tzOffsetMin * 60_000);
        const pad = (n: number) => String(n).padStart(2, '0');
        slots.push({
          startUtcMs,
          startLocal: `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())} ${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`,
        });
        if (slots.length >= 500) return slots; // hard cap: never flood a caller
      }
    }
  }
  return slots;
}

// ---------------------------------------------------------------------------
// DB layer
// ---------------------------------------------------------------------------

export async function getHoursConfig(db: D1Database, slug: string): Promise<{ config: HoursConfig; tzOffsetMin: number }> {
  const row = await db.prepare(
    'SELECT config_json, timezone FROM tenant_business_hours WHERE tenant_slug=?',
  ).bind(slug).first<{ config_json: string; timezone: string }>();
  let tz = 120; // Africa/Cairo default (no DST since 2023)
  if (row?.timezone) {
    const m = /^UTC([+-]\d{1,2})(?::(\d{2}))?$/.exec(row.timezone);
    if (m) tz = Number(m[1]) * 60 + (m[2] ? (m[1].startsWith('-') ? -1 : 1) * Number(m[2]) : 0);
  }
  return { config: parseHoursConfig(row?.config_json), tzOffsetMin: tz };
}

export async function getTakenSlots(db: D1Database, slug: string, fromMs: number, toMs: number): Promise<Set<number>> {
  const res = await db.prepare(
    'SELECT slot_start FROM booking_schedule WHERE tenant_slug=? AND slot_start>=? AND slot_start<=?',
  ).bind(slug, Math.floor(fromMs / 1000), Math.ceil(toMs / 1000)).all<{ slot_start: number }>();
  return new Set((res.results ?? []).map(r => r.slot_start * 1000));
}

export async function listAvailability(env: AvailabilityEnv, slug: string, opts?: {
  nowMs?: number; slotMinutes?: number; leadMinutes?: number; daysAhead?: number;
}): Promise<{ slots: Slot[]; configured: boolean }> {
  const { config, tzOffsetMin } = await getHoursConfig(env.DB, slug);
  const nowMs = opts?.nowMs ?? Date.now();
  if (Object.keys(config).length === 0) return { slots: [], configured: false };
  const spanMs = (opts?.daysAhead ?? 14) * DAY_MS;
  const taken = await getTakenSlots(env.DB, slug, nowMs, nowMs + spanMs);
  const slots = computeSlots(
    config, nowMs, tzOffsetMin,
    opts?.slotMinutes ?? 30, opts?.leadMinutes ?? 120, taken, opts?.daysAhead ?? 14,
  );
  return { slots, configured: true };
}

/**
 * Reserve a concrete slot for a pending booking. Atomic: the UNIQUE index on
 * (tenant_slug, slot_start) rejects a second booking of the same slot with a
 * constraint error — the caller surfaces that as «الموعد اتاخد».
 * Returns false if the booking does not exist (wrong key) — never silently ok.
 */
export async function reserveSlot(env: AvailabilityEnv, slug: string, idempotencyKey: string,
  slotStartUtcSec: number, durationMin: number, service?: string): Promise<'reserved' | 'taken' | 'no_booking'> {
  const exists = await env.DB.prepare(
    "SELECT 1 FROM booking_operations WHERE tenant_slug=? AND idempotency_key=? AND status='pending'",
  ).bind(slug, idempotencyKey).first();
  if (!exists) return 'no_booking';
  try {
    await env.DB.prepare(
      `INSERT INTO booking_schedule(tenant_slug,idempotency_key,slot_start,duration_min,service)
       VALUES(?,?,?,?,?)`,
    ).bind(slug, idempotencyKey, Math.floor(slotStartUtcSec), durationMin, service ?? null).run();
    return 'reserved';
  } catch (e: unknown) {
    const msg = String((e as Error)?.message ?? e);
    if (/UNIQUE/.test(msg)) return 'taken';
    throw e;
  }
}

/** Confirm a pending booking that already holds a slot. */
export async function confirmBooking(env: AvailabilityEnv, slug: string, idempotencyKey: string): Promise<boolean> {
  const holds = await env.DB.prepare(
    'SELECT 1 FROM booking_schedule WHERE tenant_slug=? AND idempotency_key=?',
  ).bind(slug, idempotencyKey).first();
  if (!holds) return false; // no slot held: request-only bookings can't be confirmed here
  const res = await env.DB.prepare(
    "UPDATE booking_operations SET status='confirmed' WHERE tenant_slug=? AND idempotency_key=? AND status='pending'",
  ).bind(slug, idempotencyKey).run();
  return (res.meta?.changes ?? 0) > 0;
}
