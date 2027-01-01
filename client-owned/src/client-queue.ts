// ============================================================================
// Mizan client-owned deployment — queue consumer wiring (slice 2)
// ============================================================================
// Routes process_message jobs through the dedupe + launch-gate + caps + AI
// reply pipeline. Outbound sends use the client's own channel credentials.

import { handleInboundMessage, type Channel } from "./channels";
import { sendMessengerMessage } from "./messenger";
import { sendWhatsAppMessage } from "./whatsapp";
import { ensureInstallation } from "./claim";
import { processQueueMessage } from "./maintenance";
import type { ClientEnv } from "./index";

function memoryStorage() {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string): Promise<T | undefined> { return Promise.resolve(map.get(key) as T | undefined); },
    put<T>(key: string, value: T): Promise<void> { map.set(key, value); return Promise.resolve(); },
  };
}

export async function processClientQueueMessage(env: ClientEnv, body: Record<string, unknown>): Promise<{ replied: boolean; replyReason?: string }> {
  if (body.type !== "process_message") return { replied: false, replyReason: "unknown_type" };
  const channel = String(body.channel) as Channel;
  if (channel !== "messenger" && channel !== "whatsapp") {
    await processQueueMessage(env, { ...body, type: "process_message" });
    return { replied: false, replyReason: "generic_channel" };
  }
  const installation = await ensureInstallation(env);
  const result = await handleInboundMessage(
    { DB: env.DB, MASTER_KEY: env.MASTER_KEY, INSTALLATION_ID: installation.installation_id },
    {
      channel,
      conversationId: String(body.conversationId),
      externalId: (body.externalId as string | null) ?? null,
      senderId: String(body.conversationId).split(":").slice(1).join(":") || "unknown",
      body: String(body.body),
      occurredAt: Number(body.occurredAt ?? Math.floor(Date.now() / 1000)),
    },
    {
      storage: memoryStorage(),
      send: async (ch, recipient, text, secrets) =>
        ch === "messenger" ? sendMessengerMessage(secrets, recipient, text) : sendWhatsAppMessage(secrets, recipient, text),
      // This path is reached only through a signature-verified live webhook —
      // record real launch-gate evidence (never from self-tests).
      evidence: true,
    },
  );
  return { replied: result.replied, replyReason: result.replyReason };
}
