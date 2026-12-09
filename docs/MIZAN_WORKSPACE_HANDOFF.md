# Mizan Workspace — frontend handoff

This frontend branch starts at PR #103 commit f9b2ccf. Its PR targets mizan-self-service-release; it must follow the backend PR and be reconciled with the final analytics contract before production deployment. It owns client presentation and embedded assets only.

Design reference: Gentelella v4 (https://github.com/ColorlibHQ/gentelella), a free MIT-licensed vanilla JS / SCSS dashboard with RTL and dark mode. The screenshot supplied by the owner is the visual direction. This branch implements an original compact CSS/JS adaptation in the existing Mizan shell, not a wholesale import of Gentelella or paid Insight assets. No new dependency, runtime CDN, or separate Worker was added.

## Analytics API contract — proposed for backend coordination
GET /api/client/analytics?period=7d|30d|90d (authenticated tenant scope; no tenant selector).
- period: requested period string
- generated_at: ISO timestamp
- metrics: object with calls, messages, customers, verified_outcomes, completion_rate (0–100), avg_duration_seconds, first_audio_p95_ms, followups. Each value is number or null, or {value:number|null,status:"confirmed"|"estimated"|"unavailable"}.
- series.calls: ordered array of {date:"YYYY-MM-DD",value:number|null}.
- breakdowns.call_outcomes: array of {label:string,value:number}, with mutually exclusive statuses.
- sources: object keyed by d1, langfuse, zoho, paymob, cloudflare; value is status string or {status:string,updated_at?:string}. Supported status: available, confirmed, estimated, partial, unavailable.

Use documented, period-scoped measurements only. Null means unavailable, not zero. Client metrics never contain cross-tenant data or internal provider costs. A missing analytics endpoint can fall back to the existing seven-day UTC call series; all other metrics remain unavailable. No fallback for unauthorized/forbidden requests.

## Acceptance
Verify mobile navigation, theme toggle, navigation to analytics and back, all existing client actions, 7/30/90-day switching, authorized API, unavailable and empty states, and embedded asset synchronization. No fixed conversation wording tests. The existing UI routes and DOM hooks are preserved. Live browser acceptance and the final analytics API integration are pending.
