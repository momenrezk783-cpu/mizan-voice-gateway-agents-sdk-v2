import type { MailMessage, Mailer, MailResult } from "./types";

/**
 * Internal no-transport mailer. Email delivery is intentionally not wired to
 * any external provider in this build; callers receive an honest
 * "not_configured" result instead of a runtime failure.
 */
export function createUnconfiguredMailer(_env: unknown = undefined): Mailer {
  return {
    async send(_message: MailMessage): Promise<MailResult> {
      return { ok: false, code: "not_configured", retryable: false };
    },
  };
}

export const unconfiguredMailer: Mailer = createUnconfiguredMailer();
