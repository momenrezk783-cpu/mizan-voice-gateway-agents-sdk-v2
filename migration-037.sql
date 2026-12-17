-- Link website quote requests to the client portal account that shares the same email.
-- Only an HMAC of the email is stored; the raw email stays inside details_enc.
ALTER TABLE quote_requests ADD COLUMN email_key TEXT;
CREATE INDEX IF NOT EXISTS idx_quote_requests_email ON quote_requests(email_key);
