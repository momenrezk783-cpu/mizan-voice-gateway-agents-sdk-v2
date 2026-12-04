import { normalizeMessage, validAddress, MailError, type Mailer } from "./types";

const regions: Record<string, string> = { us: "zoho.com", eu: "zoho.eu", in: "zoho.in", au: "zoho.com.au", jp: "zoho.jp", ca: "zohocloud.ca" };

export interface ZohoMailApiEnv {
  ENVIRONMENT?: string;
  ZOHO_MAIL_TRANSPORT?: string;
  ZOHO_MAIL_API_REGION?: string;
  ZOHO_MAIL_API_CLIENT_ID?: string;
  ZOHO_MAIL_API_CLIENT_SECRET?: string;
  ZOHO_MAIL_API_REFRESH_TOKEN?: string;
  ZOHO_MAIL_API_TEST_RECIPIENT?: string;
  ZOHO_MAIL_FROM?: string;
}

export function createZohoMailApiMailer(env: ZohoMailApiEnv, fetcher: typeof fetch = fetch): Mailer {
  return {
    async send(input) {
      const region = env.ZOHO_MAIL_API_REGION ?? "us";
      const domain = Object.hasOwn(regions, region) ? regions[region] : undefined;
      const from = env.ZOHO_MAIL_FROM?.trim();
      const recipient = env.ZOHO_MAIL_API_TEST_RECIPIENT?.trim();
      const clientId = env.ZOHO_MAIL_API_CLIENT_ID?.trim();
      const secret = env.ZOHO_MAIL_API_CLIENT_SECRET?.trim();
      const refresh = env.ZOHO_MAIL_API_REFRESH_TOKEN?.trim();
      if (!["preview", "staging"].includes(env.ENVIRONMENT ?? "") || !domain || !validAddress(from) ||
          !validAddress(recipient) || !clientId || !secret || !refresh) {
        return { ok: false, code: "not_configured", retryable: false };
      }
      let sending = false;
      try {
        const message = normalizeMessage(input);
        if (message.to.toLowerCase() !== recipient.toLowerCase()) throw new MailError("recipient_rejected");
        if (message.replyTo) throw new MailError("invalid_message");
        const request = (url: string, options: RequestInit) => fetcher(url, {
          ...options, redirect: "error", signal: AbortSignal.timeout(5000),
        });
        const tokenResponse = await request(`https://accounts.${domain}/oauth/v2/token`, {
          method: "POST", body: new URLSearchParams({
            grant_type: "refresh_token", client_id: clientId, client_secret: secret, refresh_token: refresh,
          }),
        });
        if (tokenResponse.status === 429) throw new MailError("rate_limited", true);
        if (tokenResponse.status >= 500) throw new MailError("network", true);
        if (!tokenResponse.ok) throw new MailError("auth_rejected");
        const token = (await tokenResponse.json<{ access_token?: string }>()).access_token;
        if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) throw new MailError("auth_rejected");

        const headers = { Authorization: `Zoho-oauthtoken ${token}`, "Content-Type": "application/json" };
        const endpoint = `https://mail.${domain}/api/accounts`;
        const list = await request(endpoint, { headers });
        if (list.status === 429) throw new MailError("rate_limited", true);
        if (list.status >= 500) throw new MailError("network", true);
        if (!list.ok) throw new MailError(list.status === 401 || list.status === 403 ? "auth_rejected" : "provider_rejected");
        interface Account {
          accountId: string;
          primaryEmailAddress?: string;
          emailAddress?: { mailId?: string; isConfirmed?: boolean }[];
        }
        const accounts = await list.json<{ status?: { code?: number }; data?: Account[] }>();
        if (accounts.status?.code !== 200 || !Array.isArray(accounts.data)) throw new MailError("provider_rejected");
        const account = accounts.data.find(a => typeof a?.accountId === "string" && /^[1-9]\d{0,39}$/.test(a.accountId) &&
          (a.primaryEmailAddress?.toLowerCase() === from.toLowerCase() || a.emailAddress?.some(
            address => address.isConfirmed === true && address.mailId?.toLowerCase() === from.toLowerCase(),
          )));
        if (!account) throw new MailError("auth_rejected");

        // A timeout can mean Zoho accepted the message. Never resend it via SMTP.
        sending = true;
        const sent = await request(`${endpoint}/${account.accountId}/messages`, {
          method: "POST", headers, body: JSON.stringify({
            fromAddress: from, toAddress: message.to, subject: message.subject,
            content: message.text, mailFormat: "plaintext", encoding: "UTF-8",
          }),
        });
        if (sent.status === 429) throw new MailError("rate_limited", true);
        if (sent.status === 401 || sent.status === 403) throw new MailError("auth_rejected");
        if (!sent.ok || (await sent.json<{ status?: { code?: number } }>()).status?.code !== 200) {
          throw new MailError("provider_rejected");
        }
        return { ok: true };
      } catch (error) {
        if (error instanceof MailError) return { ok: false, code: error.code, retryable: error.retryable };
        return { ok: false, code: "network", retryable: !sending };
      }
    },
  };
}
