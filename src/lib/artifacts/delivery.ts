// Artifact delivery adapters.
//
// Email reuses the existing Mailer abstraction (a mailer is constructed by
// the Worker entry point and injected here). Customer
// messaging channels are conversation reply APIs, not a document transport, so
// artifacts are not pushed through them. A mailer acceptance is never reported
// as recipient delivery.
import type { ArtifactDelivery, ArtifactReference } from "./contract";
import { MailError, normalizeMessage, validAddress, type MailErrorCode, type Mailer } from "../mail/types";

const DELIVERY_WINDOW_SECONDS = 3600;
const DEFAULT_HOURLY_LIMIT = 10;
const MAX_MAIL_TEXT = 180_000;

export function deliveryCapability(_env: unknown): ArtifactDelivery {
  return {
    supported: ["download"],
    email: false,
    messaging: false,
    note: "Download is available. Email delivery is not configured; messaging channels do not carry artifacts.",
  };
}

export interface ArtifactDeliveryRequest {
  channel?: unknown;
  to?: unknown;
  subject?: unknown;
}

export interface ArtifactDeliveryOutcome {
  channel: "email";
  state: "accepted" | "rejected" | "not_configured" | "rate_limited";
  provider_accepted: boolean;
  delivery_confirmed: false;
  code: MailErrorCode | null;
  retryable: boolean;
  note: string;
}

function rejected(code: MailErrorCode, retryable: boolean): ArtifactDeliveryOutcome {
  return {
    channel: "email", state: "rejected", provider_accepted: false, delivery_confirmed: false,
    code, retryable, note: "The mail message was not accepted. Nothing was delivered.",
  };
}

function mailSubject(reference: ArtifactReference, requested: unknown): string {
  const raw = typeof requested === "string" && requested.trim()
    ? requested
    : `Mizan artifact: ${reference.title}`;
  return raw.replace(/[\r\n\u0000]/gu, " ").trim().slice(0, 180) || "Mizan artifact";
}

export function artifactMailText(reference: ArtifactReference, text: string): string {
  const source = text.trim() || reference.title;
  const header = [
    reference.title,
    "",
    "Mizan artifact",
    "Artifact: " + reference.id,
    "Kind: " + reference.kind,
    "Created (UTC): " + new Date(reference.created_at * 1000).toISOString(),
    "SHA-256: " + reference.checksum.value,
    "Contract: " + reference.contract + " v" + reference.version,
    "",
    "The formatted report is available in the authorized Mizan workspace.",
    "",
    "---",
    "",
  ].join("\n");
  return (header + source).slice(0, MAX_MAIL_TEXT);
}

// Advisory per-tenant cap on outbound artifact email. It reuses the existing
// rate_limit_log table; a deployment without that table does not block the
// real mail path (the provider still rate-limits).
async function claimDeliverySlot(db: D1Database, tenant: string, hourlyLimit: number): Promise<boolean> {
  try {
    await db.prepare("DELETE FROM rate_limit_log WHERE endpoint='artifact_email' AND created_at < unixepoch() - 86400").run();
    const result = await db.prepare(`INSERT INTO rate_limit_log(tenant_slug,endpoint,blocked)
      SELECT ?, 'artifact_email', 0 WHERE (SELECT COUNT(*) FROM rate_limit_log
        WHERE tenant_slug=? AND endpoint='artifact_email' AND created_at>=unixepoch()-?) < ?`)
      .bind(tenant, tenant, DELIVERY_WINDOW_SECONDS, hourlyLimit).run();
    return result.meta.changes === 1;
  } catch {
    return true;
  }
}

export async function deliverArtifact(input: {
  db: D1Database;
  tenant: string;
  reference: ArtifactReference;
  text: string;
  mailer: Mailer;
  request: ArtifactDeliveryRequest;
  hourlyLimit?: number;
}): Promise<ArtifactDeliveryOutcome> {
  if (input.request.channel !== "email") return rejected("invalid_message", false);
  const to = typeof input.request.to === "string" ? input.request.to.trim() : "";
  if (!validAddress(to)) return rejected("invalid_message", false);
  const message = {
    to,
    subject: mailSubject(input.reference, input.request.subject),
    text: artifactMailText(input.reference, input.text),
  };
  try {
    normalizeMessage(message);
  } catch (error) {
    return rejected(error instanceof MailError ? error.code : "invalid_message", false);
  }
  if (!await claimDeliverySlot(input.db, input.tenant, input.hourlyLimit ?? DEFAULT_HOURLY_LIMIT)) {
    return {
      channel: "email", state: "rate_limited", provider_accepted: false, delivery_confirmed: false,
      code: null, retryable: true, note: "Hourly artifact email limit reached for this tenant.",
    };
  }
  let result;
  try {
    result = await input.mailer.send(message);
  } catch (error) {
    const code = error instanceof MailError ? error.code : "network";
    return rejected(code, error instanceof MailError ? error.retryable : true);
  }
  if (result.ok) {
    return {
      channel: "email", state: "accepted", provider_accepted: true, delivery_confirmed: false,
      code: null, retryable: false, note: "The mail transport accepted the message; recipient delivery is not confirmed.",
    };
  }
  if (result.code === "not_configured") {
    return {
      channel: "email", state: "not_configured", provider_accepted: false, delivery_confirmed: false,
      code: result.code, retryable: false, note: "The existing mail transport is not configured. Nothing was sent.",
    };
  }
  return {
    channel: "email", state: "rejected", provider_accepted: false, delivery_confirmed: false,
    code: result.code, retryable: result.retryable, note: "The mail transport rejected the message. Do not assume delivery.",
  };
}
