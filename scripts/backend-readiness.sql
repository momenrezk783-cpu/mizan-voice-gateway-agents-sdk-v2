-- Read-only schema inventory. Never apply migrations from this check.
-- Run against the target database, e.g. wrangler d1 execute mizan-portal-db --remote --file=./scripts/backend-readiness.sql
-- Only core_ready gates basic operation. If outgoing TTS archive is intended to be enabled,
-- additionally require tts_schema_ready plus runtime policy, storage and lifecycle checks.
WITH expected(migration_file, object_type, object_name, readiness_group) AS (VALUES
 ('migration-020.sql','table','glassbox_operation_events','core'),
 ('migration-020.sql','index','glassbox_interaction','core'),
 ('migration-020.sql','index','glassbox_retention','core'),
 ('migration-021.sql','table','owner_business_actions','core'),
 ('migration-021.sql','index','owner_business_actions_scope','core'),
 ('migration-022.sql','table','glassbox_tts_policy','optional_tts'),
 ('migration-022.sql','table','glassbox_tts_clips','optional_tts'),
 ('migration-022.sql','index','glassbox_tts_clips_scope','optional_tts'),
 ('migration-022.sql','index','glassbox_tts_clips_expiry','optional_tts'),
 ('migration-023.sql','table','voice_background_outbox','core'),
 ('migration-023.sql','index','voice_background_outbox_due','core'),
-- The call page sends its privacy acknowledgement; the token endpoint then
-- fails closed (503) when the receipt cannot be stored. Operators must apply
-- migration-040 before serving that build.
 ('migration-040.sql','table','voice_consent_receipts','core'),
 ('migration-040.sql','index','idx_voice_consent_session','core'),
 ('migration-040.sql','index','idx_voice_consent_tenant_time','core')
), inventory AS (
 SELECT e.*, CASE WHEN s.name IS NULL THEN 'missing' ELSE 'present' END AS status
 FROM expected e LEFT JOIN sqlite_master s ON s.name=e.object_name AND s.type=e.object_type
), gates AS (
 SELECT MIN(CASE WHEN readiness_group='core' THEN status='present' ELSE 1 END) AS core_ready,
        MIN(CASE WHEN readiness_group='optional_tts' THEN status='present' ELSE 1 END) AS tts_schema_ready
 FROM inventory
)
SELECT i.migration_file,i.object_type,i.object_name,i.status,i.readiness_group,
       g.core_ready,g.tts_schema_ready
 FROM inventory i CROSS JOIN gates g
 ORDER BY i.migration_file,i.object_type,i.object_name;
