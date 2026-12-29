import type { SmtpConfig } from "./smtp";
import { validAddress } from "./types";

export interface MailTransportEnv {
  MIZAN_SMTP_HOST?: string;
  MIZAN_SMTP_PORT?: string;
  MIZAN_SMTP_USER?: string;
  MIZAN_SMTP_PASSWORD?: string;
  MIZAN_MAIL_FROM?: string;
  MIZAN_MAIL_FROM_NAME?: string;
}

export function smtpMailConfig(env: MailTransportEnv): SmtpConfig | null {
  const user = typeof env.MIZAN_SMTP_USER === "string" ? env.MIZAN_SMTP_USER.trim() : "";
  const password = typeof env.MIZAN_SMTP_PASSWORD === "string" ? env.MIZAN_SMTP_PASSWORD : "";
  const from = typeof env.MIZAN_MAIL_FROM === "string" && env.MIZAN_MAIL_FROM.trim() ? env.MIZAN_MAIL_FROM.trim() : user;
  if (!validAddress(user) || !validAddress(from) || !password || password.length > 512) return null;
  const port = Number(env.MIZAN_SMTP_PORT ?? 465);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const host = typeof env.MIZAN_SMTP_HOST === "string" && env.MIZAN_SMTP_HOST.trim() ? env.MIZAN_SMTP_HOST.trim() : "";
  if (!host) return null;
  const fromName = typeof env.MIZAN_MAIL_FROM_NAME === "string" ? env.MIZAN_MAIL_FROM_NAME.trim() : "";
  return {
    host,
    port,
    username: user,
    password,
    from,
    ...(fromName ? { fromName } : {}),
    secure: port === 465 ? "tls" : "starttls",
  };
}
