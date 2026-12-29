-- Read-only aggregate health, no decrypted payloads, identities or contact data.
-- Run after migration-023, migration-039 and the message schema are present.
SELECT 'voice_outbox' source,event_type category,
 CASE WHEN recovery_attempts>=12 THEN 'review' ELSE 'pending' END state,
 COUNT(*) count,MIN(created_at) oldest_at
 FROM voice_background_outbox GROUP BY event_type,state
UNION ALL
SELECT 'customer_messages','customer_message',state,COUNT(*),MIN(updated_at)
 FROM customer_messages WHERE state IN ('queued','drafting','sending','uncertain','review') GROUP BY state
UNION ALL
-- External actions still awaiting a provider outcome or a human resolution.
SELECT 'integration_actions',provider,state,COUNT(*),MIN(updated_at)
 FROM integration_actions WHERE state IN ('pending','uncertain') GROUP BY provider,state
UNION ALL
SELECT 'booking_operations','calendar',status,COUNT(*),MIN(updated_at)
 FROM booking_operations WHERE status IN ('pending','uncertain') GROUP BY status;
