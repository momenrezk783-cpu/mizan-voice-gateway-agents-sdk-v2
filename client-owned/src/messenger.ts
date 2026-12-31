// ============================================================================
// Mizan client-owned deployment — Messenger channel (slice 2)
// ============================================================================
// Uses ONLY the client's own Facebook Page, app and tokens. The send/verify
// shapes mirror the production code in src/lib/messenger.ts (verified against
// existing code): graph.facebook.com/{version}/{pageId}/messages with
// Authorization: Bearer <token>, recipient {id}, messaging_type RESPONSE.
//
// Webhook verification: hub.mode=subscribe + hub.verify_token + hub.challenge.
// Signature: X-Hub-Signature-256 = sha256=<hex HMAC-SHA256(appSecret, rawBody)>.
//
// UNVERIFIED FROM ENVIRONMENT: the exact list of webhook subscription fields
// to enable in the client's app dashboard (the repo's existing code does not
// enumerate them). 'messages' is certain; 'messaging_postbacks' is listed as
// recommended-but-unverified in the wizard payload and report.

import { verifyWebhookSignature, type ChannelSecrets, type SignatureResult } from "./channels";

export const MESSENGER_INFO = {
  channel: "messenger",
  displayName: "Facebook Messenger",
  graphVersion: "v21.0",
  webhookPath: "/webhooks/messenger",
  // Subscription fields the client must enable on their own page/app.
  // 'messages' is required to receive message webhooks (provider-documented
  // behavior the existing code depends on). 'messaging_postbacks' is
  // recommended for button/postback flows but is NOT verified from this
  // environment's code — flagged in the report as unverified.
  subscriptionFields: ["messages" /* verified */, "messaging_postbacks" /* unverified */],
  unverifiedSubscriptionFields: ["messaging_postbacks"],
  // Exact values the client must copy from their own Meta account:
  fieldsToCopy: [
    "Page ID (the page the agent replies on)",
    "Page access token (granted to the client's own app)",
    "App secret (client's own Meta app)",
    "Verify token (generated inside this installation)",
  ],
} as const;

export type MessengerWebhookMessage = { senderId: string; externalId: string; text: string } | null;

/**
 * Parse one inbound Messenger webhook body into at most one message to
 * process. Anything the installation does not understand is ignored rather
 * than guessed at. Returns null for delivery receipts, reads, echoes, etc.
 */
export function parseMessengerWebhook(body: unknown): MessengerWebhookMessage {
  if (!body || typeof body !== "object") return null;
  const payload = body as { object?: string; entry?: unknown };
  if (payload.object !== "page" || !Array.isArray(payload.entry)) return null;
  for (const entry of payload.entry) {
    const messaging = (entry as { messaging?: unknown })?.messaging;
    if (!Array.isArray(messaging)) continue;
    for (const event of messaging) {
      const e = event as { sender?: { id?: string }; message?: { mid?: string; text?: string; is_echo?: boolean } };
      if (!e.sender?.id || !e.message?.mid || e.message.is_echo) continue;
      const text = e.message.text;
      if (typeof text !== "string" || !text) continue;
      return { senderId: e.sender.id, externalId: e.message.mid, text };
    }
  }
  return null;
}

export async function validateMessengerSignature(secrets: ChannelSecrets, rawBody: string, header: string | null): Promise<SignatureResult> {
  return verifyWebhookSignature(secrets.appSecret, rawBody, header);
}

export type MessengerSendResult = { sent: boolean; providerMessageId?: string };

/** Send via the client's own page token. Never logs the token or body. */
export async function sendMessengerMessage(
  secrets: ChannelSecrets,
  recipientId: string,
  text: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<MessengerSendResult> {
  try {
    const response = await fetchImpl(`https://graph.facebook.com/${MESSENGER_INFO.graphVersion}/${secrets.accountId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secrets.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: { id: recipientId }, messaging_type: "RESPONSE", message: { text: text.slice(0, 2000) } }),
    });
    if (!response.ok) return { sent: false };
    const receipt = (await response.json().catch(() => null)) as { message_id?: string } | null;
    return receipt?.message_id ? { sent: true, providerMessageId: receipt.message_id } : { sent: true };
  } catch {
    return { sent: false };
  }
}
