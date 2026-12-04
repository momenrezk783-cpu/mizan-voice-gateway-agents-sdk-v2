# Preview mail and managed prompts

## Langfuse

The catalog contains the bundled fallback text and stable names for voice (buffered and streaming), account support, call evaluation, business drafts, company roles and the OpenRouter smoke script. Run `node scripts/sync-langfuse-prompts.mjs` to inspect the catalog without network requests. The optional import command uses the existing project and aborts if the keys belong to any other project or an existing production version has different text.

```sh
node --env-file=.dev.vars scripts/sync-langfuse-prompts.mjs --apply --project=cmwdj74bs01myad0jo2c5q43i
```

Set `LANGFUSE_MANAGED_PROMPTS=true` only in the isolated Preview, with its Langfuse bindings. The Worker requests label `production` from Prompt Management. The label identifies the version and does not deploy to the production Worker. Failed fetches or incompatible templates use the bundled version and omit prompt name/version attributes. Generation observations export Langfuse's OTLP prompt name and version, with no prompt variables or customer text in span attributes. Company spans cover the draft invocation, including external executor calls.

## Zoho Mail

SMTP stays the default. Set `ZOHO_MAIL_TRANSPORT=api` with `ENVIRONMENT=preview` or `staging`. Configure `ZOHO_MAIL_FROM`, `ZOHO_MAIL_API_REGION` (defaults to `us`) and one controlled mailbox in `ZOHO_MAIL_API_TEST_RECIPIENT`. Configure separate Preview secrets `ZOHO_MAIL_API_CLIENT_ID`, `ZOHO_MAIL_API_CLIENT_SECRET` and `ZOHO_MAIL_API_REFRESH_TOKEN` from a dedicated Zoho Mail grant with `ZohoMail.messages.CREATE,ZohoMail.accounts.READ`.

With an authenticated super-admin Preview session, a same-origin POST to `/api/admin/preview/zoho-mail/test` sends a fixed synthetic message to the configured test mailbox. The API transport does not retry an ambiguous send through SMTP. Per-message Reply-To is supported by SMTP and rejected by the Preview API mailer.

[Langfuse prompt linking](https://langfuse.com/docs/prompt-management/features/link-to-traces) · [Zoho Mail API](https://www.zoho.com/mail/help/api/post-send-an-email.html)
