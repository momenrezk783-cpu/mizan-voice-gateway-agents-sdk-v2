-- Expand CRM region values. Apply once through the migration runner.
CREATE TABLE zoho_integrations_multidc (
 tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
 service TEXT NOT NULL CHECK(service IN ('crm','desk','bookings','billing')),
 region TEXT NOT NULL CHECK(region IN ('us','eu','in','au','jp','ca','uk','sa','cn')),
 config_json TEXT NOT NULL, secret_enc TEXT, revision TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
 updated_at INTEGER NOT NULL DEFAULT(unixepoch()),
 PRIMARY KEY(tenant_slug,service)
);
INSERT INTO zoho_integrations_multidc(tenant_slug,service,region,config_json,secret_enc,revision,enabled,updated_at)
 SELECT tenant_slug,service,region,config_json,secret_enc,revision,enabled,updated_at FROM zoho_integrations;
DROP TABLE zoho_integrations;
ALTER TABLE zoho_integrations_multidc RENAME TO zoho_integrations;
