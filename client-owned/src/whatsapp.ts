// ============================================================================
// Mizan client-owned deployment — WhatsApp channel (slice 2)
// ============================================================================
// Uses ONLY the client's own WhatsApp Business Account, phone number and
// tokens, via the Meta WhatsApp Cloud API. Never a vendor central app.
//
// Webhook verification and signature scheme are identical to Messenger
// (X-Hub-Signature-256 over the raw body; hub.mode/hub.verify_token/
// hub.challenge) — the same Meta scheme the repo's production Messenger code
// already implements.
//
// UNVERIFIED FROM ENVIRONMENT: the repo contains WhatsApp inbox tables but no
// Cloud API webhook parser, so the exact subscription field list and the
// webhook payload shape below are based on provider documentation knowledge,
// NOT verified from code in this environment. Flagged in the report.

import { verifyWebhookSignature, type ChannelSecrets, type SignatureResult } from "./channels";

export const WHATSAPP_INFO = {
  channel: "whatsapp",
  displayName: "WhatsApp Cloud API",
  graphVersion: "v21.0",
  webhookPath: "/webhooks/whatsapp",
  // Provider documentation lists 'messages' as the subscription field needed
  // for inbound message webhooks. The existing repo code does not enumerate
  // fields for the Cloud API — treat as UNVERIFIED from this environment.
  subscriptionFields: ["messages" /* unverified-from-code */],
  unverifiedSubscriptionFields: ["messages"],
  fieldsToCopy: [
    "Phone number ID (the client's WhatsApp business phone number)",
    "WhatsApp Business Account ID",
    "Permanent access token from the client's own Meta app",
    "App secret (client's own Meta app)",
    "Verify token (generated inside this installation)",
  ],
} as const;

export type WhatsAppWebhookMessage = { senderId: string; externalId: string; text: string } | null;

/** Parse one inbound WhatsApp Cloud API webhook body; null if nothing to process. */
export function parseWhatsAppWebhook(body: unknown): WhatsAppWebhookMessage {
  if (!body || typeof body !== "object") return null;
  const payload = body as { object?: string; entry?: unknown };
  if (payload.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) return null;
  for (const entry of payload.entry) {
    const changes = (entry as { changes?: unknown })?.changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      const value = (change as { value?: unknown })?.value as { messages?: unknown } | undefined;
      if (!value || !Array.isArray(value.messages)) continue;
      for (const message of value.messages) {
        const m = message as { id?: string; from?: string; type?: string; text?: { body?: string } };
        if (!m.id || !m.from) continue;
        const text = m.type === "text" ? m.text?.body : undefined;
        if (typeof text !== "string" || !text) continue;
        return { senderId: m.from, externalId: m.id, text };
      }
    }
  }
  return null;
}

export async function validateWhatsAppSignature(secrets: ChannelSecrets, rawBody: string, header: string | null): Promise<SignatureResult> {
  return verifyWebhookSignature(secrets.appSecret, rawBody, header);
}

export type WhatsAppSendResult = { sent: boolean; providerMessageId?: string };

/** Send via the client's own phone number ID and permanent token. */
export async function sendWhatsAppMessage(
  secrets: ChannelSecrets,
  recipientPhone: string,
  text: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<WhatsAppSendResult> {
  try {
    const response = await fetchImpl(`https://graph.facebook.com/${WHATSAPP_INFO.graphVersion}/${secrets.accountId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secrets.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: recipientPhone, type: "text", text: { body: text.slice(0, 4096) } }),
    });
    if (!response.ok) return { sent: false };
    const receipt = (await response.json().catch(() => null)) as { messages?: { id?: string }[] } | null;
    const id = receipt?.messages?.[0]?.id;
    return id ? { sent: true, providerMessageId: id } : { sent: true };
  } catch {
    return { sent: false };
  }
}
