import { connect } from "cloudflare:sockets";
import { createSmtpMailer, type SmtpSocket } from "./smtp";
import type { MailMessage, Mailer, MailResult } from "./types";
import { zohoMailConfig, type ZohoMailEnv } from "./zoho-config";

import { createZohoMailApiMailer, type ZohoMailApiEnv } from "./zoho-api";

const notConfigured: Mailer = {
  async send(_message: MailMessage): Promise<MailResult> {
    return { ok: false, code: "not_configured", retryable: false };
  },
};

export function zohoMailer(env: ZohoMailEnv & ZohoMailApiEnv): Mailer {
  if ((env.ENVIRONMENT === "preview" || env.ENVIRONMENT === "staging") && env.ZOHO_MAIL_TRANSPORT === "api") {
    return createZohoMailApiMailer(env);
  }
  const config = zohoMailConfig(env);
  if (!config) return notConfigured;
  return createSmtpMailer(config, (address, options) => connect(address, options) as unknown as SmtpSocket);
}
