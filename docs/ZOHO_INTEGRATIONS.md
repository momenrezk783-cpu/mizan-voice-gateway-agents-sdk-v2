# Zoho integrations — setup and owner testing

This PR is independent of the voice-clip repair PR #37 and starts from
`main@7efb0bf63b0d3e40b5657c4e157ec8d4911dbe3b`. It does not deploy or activate a
Zoho account. All provider requests in automated tests are mocked.

## Included

- **CRM:** export a call's confirmed private-form contact and minimal request
  metadata to Leads or Contacts using v8 upsert and a dedicated unique External
  ID field. An exported call is a snapshot, not continuous two-way CRM sync.
- **Desk:** create a ticket and native contact using configured organization and
  department IDs; keep one durable export per call/service.
- **Bookings:** configure staff/service IDs, query availability, and use OAuth
  refresh with the existing guarded call-booking path. Existing direct-token
  Zoho, Cal.com and webhook calendar configurations continue to work.
- **Billing:** create a draft invoice from a call's confirmed contact (Zoho Books
  / Zoho Subscriptions), keep it in `draft`, and require explicit human admin
  review (`pending_review` -> `approved`/`sent` or `rejected`/`cancelled`) before
  any external send. No payment collection or auto-charge is implemented.
- Regional OAuth refresh and encrypted token caching, write-only credentials,
  verification, local disconnect and explicit reconciliation of ambiguous exports.
- A **تكاملات Zoho** page in the tenant portal. Viewing call details preselects
  its ID for export. No brand colors or voice/persona rules are changed.

## What you need for a live test later

1. Apply **migration-008.sql after migrations 001–007 in an isolated staging
   database**, using that staging configuration. The migration is additive and
   repeatable. No migration was applied to Cloudflare by this PR.
2. Keep the existing `CONTACT_ENC_KEY` unchanged. It encrypts OAuth client secrets,
   refresh tokens and cached access tokens. Do not put credentials in Git or URLs.
3. In the Zoho API console, obtain a server/self-client grant and refresh token
   for the correct product, organization, data center and scopes. This version
   accepts those credentials through manual setup. CRM also supports the consent flow below.
4. Supported data centers: `us`, `eu`, `in`, `au`, `jp`, `ca`. CRM additionally supports `uk`, `sa`, and `cn`. OAuth domains and
   API origins are pinned to the selected center; the token response's
   `api_domain` must match. CRM sandbox/developer API domains are not supported
   in this version: use a separate test organization in a supported center.
5. Open the tenant portal → **تكاملات Zoho** → select the service. Enter the
   product settings and the three OAuth fields; explicitly confirm sharing the
   request/contact data; save. Leave the three secret inputs empty on later
   config edits to preserve the grant. Changing region requires new credentials.
6. Press **فحص OAuth**. It performs an actual token refresh without creating a
   lead, contact, ticket or booking. Success verifies the grant, not every scope,
   unique field, department, staff member, plan entitlement or mandatory field.

### CRM connect button

For a new CRM connection, apply `migration-014.sql` and then `migration-015.sql` after existing migrations.
Register a Zoho **Server-based Application** in the account's data center.
Register the exact authorized redirect URI
`https://www.mizanconsult.com/api/client/integrations/zoho/crm/oauth/callback` for
the portal on that hostname. The Worker checks that the configured callback
origin matches the portal origin. Configure the following Worker bindings.

- `ZOHO_CRM_OAUTH_CLIENT_ID` and `ZOHO_CRM_OAUTH_CLIENT_SECRET` for the server application.
- `ZOHO_CRM_OAUTH_REGIONS` as a JSON secret keyed by the enabled regions. An empty
  regional object uses the shared client ID and secret. A regional object can set
  `clientId` and `clientSecret` explicitly. China can use a separate Zoho app
  registered there. Set `authorizationRegion` only if the app was registered
  outside the default US authorization center. China uses its own center.
- The existing `ZOHO_CRM_OAUTH_REGION` still supports an installation configured for a single region.
- `ZOHO_CRM_OAUTH_REDIRECT_URI` for the exact registered callback.

In the Zoho API Console, enable Multi-DC under the app's Settings for the regions
that app is allowed to serve. Example binding for a shared grant configuration
with a separate China app (placeholders below):

```json
{"us":{},"eu":{},"in":{},"au":{},"jp":{},"ca":{},"uk":{},"sa":{},"cn":{"clientId":"CN_CLIENT_ID","clientSecret":"CN_CLIENT_SECRET"}}
```

In the portal, select CRM and the matching region and module. Enter the existing
external ID field, confirm sharing, and click **ربط Zoho**. Approve access on the
Zoho consent screen. The portal exchanges the authorization code using the
existing authenticated session and a short-lived, one-time tenant-bound state.
It saves the refresh grant encrypted and refreshes access using the existing
token flow. The credentials are write-only and the manual inputs remain empty.
Existing active connections can still be verified or edited via manual setup.

### Product requirements

| Service | Setup | Required access |
|---|---|---|
| CRM | Leads or Contacts; create a dedicated unique External ID single-line field, e.g. `Mizan_Reference`, and supply its exact API name | Module-scoped write/upsert and read for reconciliation. Documented broad module scope examples: `ZohoCRM.modules.leads.ALL` or `ZohoCRM.modules.contacts.ALL`; narrow permissions according to your account requirements |
| Desk | Organization ID and department ID, both entered as digit strings | Ticket creation/read and permission to create the nested contact; product/field permissions also apply |
| Bookings | Staff ID and service ID, both digit strings | `zohobookings.data.CREATE`, with the selected staff/service available to the account |
| Billing | Organization ID (Zoho Books organization), entered as a digit string | `ZohoSubscriptions.invoices.CREATE` for draft creation and the reviewed send flow; no payment or auto-charge |

Custom mandatory CRM layout fields are not mapped in this version; use a test
layout compatible with Last_Name, Phone, optional Email, Description and the
dedicated External ID field. Desk can apply the customer's existing automations
or notifications. These CRM/Desk exports do not send an email/SMS/WhatsApp
message themselves.

Confirm the business's caller disclosure and purpose cover sending the contact
to its selected Zoho service before activating it for customers. Export uses
only the existing confirmed private form; it does not infer contacts from speech,
send audio/full transcripts, or export legacy encrypted contact fields.

## APIs

All paths below start with `/api/client/`. Existing signed session authentication
provides the tenant. The body cannot select another tenant. Mutations require
an Origin matching the API origin. Only clinic_admin/super_admin may use them.
Configuration/exports responses use `Cache-Control: no-store` and never return
credentials or arbitrary provider response bodies.

| Method | Path | Purpose |
|---|---|---|
| GET | `integrations/zoho/:service` | Non-secret config and enabled status |
| PUT | `integrations/zoho/:service` | Save config/grant; no remote request |
| DELETE | `integrations/zoho/:service` | Clear local secrets and disable connection |
| POST | `integrations/zoho/:service/verify` | Force OAuth refresh only |
| GET | `integrations/zoho/bookings/availability?date=YYYY-MM-DD` | Slots and the provider's actual timezone |
| POST | `sessions/:id/zoho/crm` | Export confirmed private contact to CRM |
| POST | `sessions/:id/zoho/desk` | Export confirmed private contact as a ticket |
| POST | `sessions/:id/zoho/:service/reconcile` | Verify an existing remote record and settle a pending CRM/Desk export |
| GET | `integrations/zoho/exports` | Latest 100 tenant-scoped export statuses |

Service is `crm`, `desk` or `bookings`. Super-admin equivalents start with
`/api/admin/tenants/:slug/` instead of `/api/client/`; the existing super-admin
gate and tenant-existence check apply.

Example CRM setup body (placeholders only):

```json
{
  "region": "eu",
  "config": {"module": "Leads", "external_id_field": "Mizan_Reference"},
  "credentials": {
    "client_id": "<client-id>",
    "client_secret": "<client-secret>",
    "refresh_token": "<refresh-token>"
  },
  "share_contact": true
}
```

Desk config: `{"org_id":"123456","department_id":"234567"}`.
Bookings config: `{"service_id":"345678","staff_id":"456789"}`.
Billing config: `{"org_id":"949604914"}`.
IDs must be strings to avoid rounding large provider IDs.

Export body: `{"confirm":true}`. Reconcile body:
`{"confirm":true,"external_id":"<existing-provider-record-id>"}`.
Send the JSON body `{}` for verify and disconnect too: the existing Worker API
requires a JSON object on all mutations.
The CRM or Desk record must contain the exact hashed call reference created by
Mizan; a record from another call cannot be attached by supplying its ID.

## Test sequence

1. Create a synthetic call and submit its private contact form with your test
   contact. Open its call details in the portal to preselect its ID.
2. Select CRM, confirm export and export. Check a provider record ID appears,
   inspect Zoho, and export the same call again: it must return the original ID.
3. Select Desk and repeat: exactly one ticket should exist for the call.
4. Configure Bookings. This replaces the active calendar integration, preserving
   a local encrypted backup of the previous configuration. Availability preserves
   Zoho's timezone and 12/24-hour format. The existing call booking path still
   interprets requested date/time in Africa/Cairo and confirms only a positive
   provider result with a booking reference. Availability does not reserve a slot.
5. Make a synthetic booking through the existing call flow, then check the actual
   Zoho appointment. A mere request/HTTP success is not a confirmed appointment.
6. Disconnect Bookings: the previous calendar is restored if Bookings is still
   selected. A manually selected replacement calendar is never overwritten.
7. Test another tenant: it must not see config, contacts or export histories from
   the first tenant. Test invalid/revoked tokens and a pending export as well.

## Failure, concurrency and reversibility

- OAuth is refreshed before expiry, with encrypted cache and compare-and-swap
  updates. A concurrent disconnect/setup replacement cannot restore old secrets.
- Only the fixed allowlisted account/API domains are called; redirects are
  forbidden; requests time out after 8 seconds and provider JSON is size-limited.
- CRM/Desk export claims a durable `(tenant, service, session)` key before the
  provider write. After a timeout, error or missing confirmation it returns
  **202 pending**, with no automatic resubmission, even if the caller retries.
- To settle a pending export, inspect Zoho and use **تحقق من السجل** with the
  existing ID. Mizan reads the record and verifies its call reference. This needs
  the corresponding read permission. Do not create a replacement record blindly.
- Setup edits change the connection revision. Existing exports are preserved;
  they cannot silently write to or reconcile against a different destination.
  Resolve pending exports before replacing account/configuration. If a grant was
  revoked and the old record cannot be inspected, manual administrative review is
  necessary; this version has no 'reset and resend' endpoint.
- Disconnect is local, not remote grant revocation, remote record deletion or
  cancellation of an already-started request. Revoke the grant in Zoho if needed.
- Before rolling code back after live setup, disconnect Bookings first to restore
  the previous calendar. CRM/Desk are explicit operator actions, not background
  automatic exports. Reverting/closing the PR before deployment has no live effect.
- Additive tables can remain when reverting code; no destructive down migration
  is needed. Existing external records and operational evidence are not erased.

Not included: CRM inbound sync, automatic post-call exports, public OAuth redirect
onboarding, booking rescheduling/cancellation, provider event subscriptions,
payment collection or Zoho Flow/Catalyst hosting. Those are separate extensions,
not prerequisites for testing these three connectors.

## Verification

`npm run test:zoho` exercises real SQLite migrations, encrypted credentials, OAuth
renewal/cache/rejection, region checks, tenant isolation, actual Worker auth/routes,
CRM/Desk writes and reconciliation, duplicate prevention, and the actual Bookings
execution path with mocked provider I/O. `npm run test:zoho:browser` tests the real
portal/auth/API/SQLite with mocked provider transport in Chromium.

The dedicated **Zoho integration checks** workflow runs typecheck, Zoho tests,
asset verification, an isolated Wrangler dry-run and browser acceptance. The
existing production release gate is unchanged in strength. On the main baseline,
its unrelated clip test fails (`s01_t3 !== s01`), addressed separately by PR #37.
See [verification evidence](evidence/zoho-integrations-2026-11-21.json).

## Official references checked

- https://www.zoho.com/crm/developer/docs/api/v8/upsert-records.html
- https://www.zoho.com/crm/developer/docs/api/v8/upsert-records-ext.html
- https://www.zoho.com/crm/developer/docs/api/v8/refresh.html
- https://desk.zoho.com/DeskAPIDocument
- https://www.zoho.com/bookings/help/api/v1/oauthauthentication.html
- https://www.zoho.com/bookings/help/api/v1/fetch-availability.html
- https://www.zoho.com/bookings/help/api/v1/book-appointment.html

## Mail (separate from CRM/Desk/Bookings)

`src/lib/mail` adds an outbound plain-text sender over Zoho Mail SMTP for
business notifications such as overdue-invoice follow-up. It is independent of
the three connectors above and does not change their behaviour.

- Required: `ZOHO_SMTP_USER` (mailbox), `ZOHO_SMTP_PASSWORD` (a Zoho
  app-specific password stored with `wrangler secret put`), and
  `ZOHO_MAIL_FROM` (defaults to the mailbox).
- Optional: `ZOHO_MAIL_FROM_NAME`, `ZOHO_SMTP_HOST` (`smtp.zoho.com`),
  `ZOHO_SMTP_PORT` (`465` implicit TLS; any other port uses STARTTLS).
- `zohoMailer(env)` returns a sender that reports `not_configured` from
  `send()` when the configuration is missing or invalid. `createSmtpMailer`
  validates an explicit configuration at construction.
- The Worker opens the TCP connection with `cloudflare:sockets`. Confirm the
  account allows outbound 465/587 before enabling live sending.
- `tests/mailer.test.mjs` uses a fake socket; no SMTP or network connection is
  made in automated tests. SPF/DKIM are managed by Zoho for the mailbox domain.
