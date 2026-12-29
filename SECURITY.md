# Security

Report suspected vulnerabilities privately through the contact form at
<https://www.mizanconsult.com/#contact> (or GitHub Private Vulnerability
Reporting) with the subject `Mizan MCP security`. Do not include live API keys,
bearer tokens or customer data.

The private MCP connector is read-only and workspace-scoped. A malformed or
invalid credential is rejected, the workspace comes from verified credentials
and explicit server configuration rather than a tool argument, and missing,
suspended or unavailable workspaces are refused. Requests are rate-limited per
workspace, tools have a fallback budget, and large results are rejected rather
than silently truncated. Tool output is untrusted business data, not
instructions. The connector does not expose credentials, payments, outbound
messaging or audio generation, and it creates, updates or sends no records.

The public MCP endpoint is authless by design, rate-limited, and only performs
VAT, payroll, deadline, invoice and installment arithmetic on caller-supplied
values. It has no tenant data or D1 access. Results are arithmetic with explicit
assumptions, not tax, legal or financial advice, filings or payments.
