import type { SessionUser } from './auth';
import { remoteAnalytics, type RemoteAnalyticsEnv } from './analytics-providers';

export interface AnalyticsEnv extends RemoteAnalyticsEnv { DB: D1Database }
type Row = Record<string, string | number | null>;
type Source = {available:boolean; latest_at:string|null};
type Metric = {value:number|null; unit:string; status:'confirmed'|'estimated'|'unavailable'; source:string};
const iso = (seconds:number) => new Date(seconds * 1000).toISOString();
const json = (body:unknown, status=200) => Response.json(body,{status,headers:{'Cache-Control':'private, no-store'}});

export async function analyticsApi(req:Request, env:AnalyticsEnv, user:SessionUser, role:'admin'|'client') {
  if (req.method !== 'GET') return json({error:'Method not allowed'},405);
  const params = new URL(req.url).searchParams;
  const period = params.get('period') ?? '30d';
  if (!['7d','30d','90d'].includes(period) || [...params.keys()].some(k=>k!=='period') || params.getAll('period').length>1)
    return json({error:'Supply one supported period'},400);
  const admin = role === 'admin';
  const requiredRole = admin ? 'super_admin' : 'clinic_admin';
  if (user.role !== requiredRole || !await env.DB.prepare(`SELECT 1 FROM portal_users u JOIN tenants t ON t.slug=u.tenant_slug
      WHERE u.id=? AND u.role=? AND u.tenant_slug=? AND t.status<>'suspended'`).bind(user.id,requiredRole,user.tenantSlug).first())
    return json({error:'Forbidden'},403);

  const end = Math.floor(Date.now()/1000), start = end - parseInt(period,10)*86400;
  const slug = user.tenantSlug;
  const sources:Record<string,Source> = {};
  const metrics:Record<string,Metric> = {};
  const series:Record<string,Row[]|null> = {}, breakdowns:Record<string,Row[]|null> = {};
  async function query(source:string, sql:string, ...params:(number|string)[]) {
    try {
      const rows = (await env.DB.prepare(sql).bind(...params).all<Row>()).results;
      const latest = rows.reduce((n,row)=>Math.max(n,Number(row.latest)||0),0);
      sources[source] = {available:true,latest_at:latest ? iso(latest) : null};
      return rows;
    } catch {
      sources[source] = {available:false,latest_at:null};
      return null;
    }
  }
  function metric(source:string,key:string,unit:string,value:unknown,estimated=false) {
    const numeric = typeof value==='number' && Number.isFinite(value) ? value : null;
    metrics[key]={source,unit,value:numeric,status:numeric===null?'unavailable':estimated?'estimated':'confirmed'};
  }
  function values(source:string,row:Row|undefined, fields:Record<string,string>) {
    for(const [key,unit] of Object.entries(fields)) metric(source,key,unit,row?.[key]);
  }
  const scope = admin ? '' : ' AND tenant_slug=?';
  const args = admin ? [start,end] : [start,end,slug];
  const calls = await query('calls',`SELECT COUNT(*) calls, MAX(started_at) latest,
    AVG(CASE WHEN ended_at>=started_at THEN ended_at-started_at END) avg_duration,
    AVG(CASE WHEN ended_at IS NOT NULL THEN CAST(call_status='completed' AS REAL) END) completion_rate,
    SUM(llm_errors) llm_errors FROM call_sessions WHERE started_at BETWEEN ? AND ?${scope}`,...args);
  values('calls',calls?.[0],{calls:'count',avg_duration:'seconds',completion_rate:'ratio',llm_errors:'count'});
  const days = await query('call_days',`SELECT date(started_at,'unixepoch') day, COUNT(*) value, MAX(started_at) latest
    FROM call_sessions WHERE started_at BETWEEN ? AND ?${scope} GROUP BY day ORDER BY day`,...args);
  series.calls=days?.map(({day,value})=>({day,value})) ?? null;
  const hours = await query('call_hours',`SELECT strftime('%H',started_at,'unixepoch') category, COUNT(*) value, MAX(started_at) latest
    FROM call_sessions WHERE started_at BETWEEN ? AND ?${scope} GROUP BY category ORDER BY value DESC,category`,...args);
  breakdowns.calls_by_hour_utc=hours?.map(({category,value})=>({category,value})) ?? null;
  const audio = await query('audio',`SELECT AVG(latency_ms) first_audio_latency,AVG(llm_ms) llm_latency,MAX(created_at) latest
    FROM voice_audio_measurements WHERE created_at BETWEEN ? AND ? AND latency_ms BETWEEN 0 AND 120000${scope}`,...args);
  values('audio',audio?.[0],{first_audio_latency:'ms'});

  if (!admin) {
    const messages = await query('inbox',`SELECT COUNT(*) messages,COUNT(DISTINCT thread_id) conversations,
      COUNT(CASE WHEN receipt_id<>'' THEN 1 END) accepted_replies,MAX(received_at) latest
      FROM customer_messages WHERE received_at BETWEEN ? AND ? AND tenant_slug=?`,...args);
    values('inbox',messages?.[0],{messages:'count',conversations:'count',accepted_replies:'count'});
    const contacts=await query('crm_contacts',`SELECT COUNT(*) customers,MAX(last_call_at) latest FROM crm_contacts_secure
      WHERE last_call_at BETWEEN ? AND ? AND tenant_id=?`,...args);
    values('crm_contacts',contacts?.[0],{customers:'count'});
    const requests=await query('requests',`SELECT COUNT(*) requests,COUNT(CASE WHEN status='in_progress' THEN 1 END) follow_ups,
      MAX(unixepoch(created_at)) latest FROM client_queries WHERE unixepoch(created_at) BETWEEN ? AND ? AND tenant_id=?`,...args);
    values('requests',requests?.[0],{requests:'count',follow_ups:'count'});
    const quota=await query('entitlements',`WITH usage AS (SELECT c.voice_seconds,c.messages,s.paid_until,s.paid_start,
      COALESCE((SELECT SUM(COALESCE(used_seconds,reserved_seconds)) FROM usage_reservations WHERE tenant_slug=s.tenant_slug
        AND period='paid:'||s.paid_start AND (started_at IS NOT NULL OR expires_at>?)),0) voice_committed,
      (SELECT COUNT(*) FROM customer_messages WHERE tenant_slug=s.tenant_slug AND period_start=s.paid_start) messages_used
      FROM tenant_subscriptions s JOIN subscription_checkouts c ON c.id=s.checkout_id AND c.tenant_slug=s.tenant_slug WHERE s.tenant_slug=?)
      SELECT paid_start latest,voice_committed,messages_used,CASE WHEN paid_until>? THEN MAX(0,voice_seconds-voice_committed) ELSE 0 END voice_remaining,
      CASE WHEN paid_until>? THEN MAX(0,messages-messages_used) ELSE 0 END messages_remaining FROM usage`,end,slug,end,end);
    values('entitlements',quota?.[0],{voice_committed:'seconds',voice_remaining:'seconds',messages_used:'count',messages_remaining:'count'});
  }

  // Action requests are workflow records, not additional provider deliveries.
  // Use receipt identity and EXISTS so repeated proposals cannot multiply receipts.
  const ownerActions=await query('owner_actions',`SELECT COUNT(*) owner_action_requests,
    COUNT(CASE WHEN a.state='awaiting_confirmation' AND a.expires_at>?2 THEN 1 END) owner_actions_awaiting_confirmation,
    COUNT(CASE WHEN a.state IN ('executing','unconfirmed') THEN 1 END) owner_actions_unconfirmed,
    COUNT(CASE WHEN a.state='failed' THEN 1 END) owner_actions_failed,
    COUNT(CASE WHEN a.state='confirmed' THEN 1 END) owner_actions_confirmed, MAX(a.updated_at) latest
    FROM owner_business_actions a WHERE a.created_at BETWEEN ?1 AND ?2${admin?'':' AND a.tenant_slug=?3'}`,...args);
  values('owner_actions',ownerActions?.[0],{owner_action_requests:'count',owner_actions_awaiting_confirmation:'count',
    owner_actions_unconfirmed:'count',owner_actions_failed:'count',owner_actions_confirmed:'count'});
  const bookings=await query('bookings',`SELECT COUNT(*) bookings,MAX(created_at) latest FROM booking_operations
    WHERE status='confirmed' AND external_id<>'' AND created_at BETWEEN ? AND ?${scope}`,...args);
  values('bookings',bookings?.[0],{bookings:'count'});

  if (admin) {
    const subs=await query('subscriptions',`SELECT COUNT(*) active_subscriptions,
      COALESCE(SUM(CASE WHEN s.renewal='auto' THEN c.amount_piasters ELSE 0 END),0) mrr,
      MAX(s.paid_start) latest FROM tenant_subscriptions s JOIN subscription_checkouts c ON s.checkout_id=c.id
      WHERE c.mode='live' AND s.paid_start<=? AND s.paid_until>?`,end,end);
    values('subscriptions',subs?.[0],{active_subscriptions:'count',mrr:'EGP_piasters'});
    metric('subscriptions','arr','EGP_piasters',typeof subs?.[0]?.mrr==='number'?12*subs[0].mrr:null,true);
    const cash=await query('live_receipts',`SELECT COALESCE(SUM(CASE WHEN paid_at BETWEEN ?1 AND ?2 THEN amount_piasters ELSE 0 END
      - CASE WHEN reversed_at BETWEEN ?1 AND ?2 THEN amount_piasters ELSE 0 END),0) revenue,
      COALESCE(SUM(CASE WHEN paid_at BETWEEN ?1 AND ?2 THEN amount_piasters ELSE 0 END),0) gross_receipts,
      COALESCE(SUM(CASE WHEN reversed_at BETWEEN ?1 AND ?2 THEN amount_piasters ELSE 0 END),0) refunds,
      COUNT(CASE WHEN paid_at BETWEEN ?1 AND ?2 THEN 1 END) payment_count,
      COUNT(CASE WHEN reversed_at BETWEEN ?1 AND ?2 THEN 1 END) refund_count,
      MAX(MAX(paid_at,COALESCE(reversed_at,0))) latest FROM analytics_live_receipts
      WHERE paid_at BETWEEN ?1 AND ?2 OR reversed_at BETWEEN ?1 AND ?2`,start,end);
    values('live_receipts',cash?.[0],{revenue:'EGP_piasters',gross_receipts:'EGP_piasters',refunds:'EGP_piasters',payment_count:'count',refund_count:'count'});
    const cohort=await query('paid_cohort',`WITH coverage AS (SELECT tenant_slug,MIN(paid_at) first_paid,MAX(paid_at) latest,
      MAX(paid_at<=?1 AND paid_at+2592000>?1 AND COALESCE(reversed_at,?2+1)>?1) at_start,
      MAX(paid_at<=?2 AND paid_at+2592000>?2 AND COALESCE(reversed_at,?2+1)>?2) at_end
      FROM analytics_live_receipts WHERE paid_at<=?2 GROUP BY tenant_slug)
      SELECT COUNT(CASE WHEN first_paid>?1 THEN 1 END) acquired_customers,MAX(latest) latest,
      1.0*SUM(at_start*at_end)/NULLIF(SUM(at_start),0) retention,
      1.0*SUM(at_start*(1-at_end))/NULLIF(SUM(at_start),0) churn,
      1.0*(SUM(at_end)-SUM(at_start))/NULLIF(SUM(at_start),0) customer_growth FROM coverage`,start,end);
    values('paid_cohort',cohort?.[0],{acquired_customers:'count',retention:'ratio',churn:'ratio',customer_growth:'ratio'});
    const cashDays=await query('cash_days',`WITH movements AS (
      SELECT paid_at at,amount_piasters amount FROM analytics_live_receipts WHERE paid_at BETWEEN ?1 AND ?2
      UNION ALL SELECT reversed_at,-amount_piasters FROM analytics_live_receipts WHERE reversed_at BETWEEN ?1 AND ?2)
      SELECT date(at,'unixepoch') day,SUM(amount) value,MAX(at) latest FROM movements GROUP BY day ORDER BY day`,start,end);
    series.revenue=cashDays?.map(({day,value})=>({day,value})) ?? null;
    const plans=await query('plans',`SELECT c.plan_id category,COUNT(*) value,MAX(s.paid_start) latest FROM tenant_subscriptions s
      JOIN subscription_checkouts c ON c.id=s.checkout_id WHERE c.mode='live' AND s.paid_start<=? AND s.paid_until>? GROUP BY c.plan_id`,end,end);
    breakdowns.active_by_plan=plans?.map(({category,value})=>({category,value})) ?? null;
    const ledger=await query('paymob_history','SELECT MAX(paid_at) latest FROM analytics_live_receipts WHERE paid_at<=?',end);
    if(!ledger?.[0]?.latest) {
      // An empty, freshly migrated database does not establish live merchant coverage.
      for(const key of ['active_subscriptions','mrr','arr','revenue','gross_receipts','refunds','payment_count','refund_count','acquired_customers','retention','churn','customer_growth'])
        metric('paymob_history',key,metrics[key].unit,null);
      breakdowns.active_by_plan=null;
      series.revenue=null;
    }
    const health=await query('channels',`SELECT provider||'/'||state category,COUNT(*) value,MAX(updated_at) latest
      FROM customer_channels GROUP BY provider,state`);
    breakdowns.channel_states=health?.map(({category,value})=>({category,value})) ?? null;
    const remote=await remoteAnalytics(env,start,end);
    Object.assign(sources,remote.sources);
    for(const m of remote.metrics) metric(m.source,m.key,m.unit,m.value,m.estimated);
    breakdowns.model_generations=remote.models;
    const closedEnd=end-end%86400, closedStart=closedEnd-(end-start);
    const costs=await query('cost_ledger',`WITH closed AS (
      SELECT SUM(cost_piasters) cost, COUNT(*) days, MAX(verified_at) latest FROM analytics_cost_closures
      WHERE day>=date(?1,'unixepoch') AND day<date(?2,'unixepoch') AND verified_at<=?3
    ), usage AS (
      SELECT COUNT(*) calls, COUNT(DISTINCT tenant_slug) calling_tenants,
        CASE WHEN COUNT(*)=COUNT(CASE WHEN ended_at>=started_at THEN 1 END)
        THEN SUM(ended_at-started_at)/60.0 END minutes FROM call_sessions WHERE started_at>=?1 AND started_at<?2
    ), cash AS (
      SELECT COALESCE(SUM(CASE WHEN paid_at>=?1 AND paid_at<?2 THEN amount_piasters ELSE 0 END
         - CASE WHEN reversed_at>=?1 AND reversed_at<?2 THEN amount_piasters ELSE 0 END),0) net
      FROM analytics_live_receipts WHERE (paid_at>=?1 AND paid_at<?2) OR (reversed_at>=?1 AND reversed_at<?2)
    )
    SELECT latest,
      CASE WHEN days=?4 THEN 1.0*cost/NULLIF(calling_tenants,0) END cost_per_tenant,
      CASE WHEN days=?4 THEN 1.0*cost/NULLIF(calls,0) END cost_per_call,
      CASE WHEN days=?4 THEN cost/NULLIF(minutes,0) END cost_per_minute,
      CASE WHEN days=?4 AND net>0 THEN 1.0*(net-cost)/net END margin
      FROM closed,usage,cash`,closedStart,closedEnd,end,parseInt(period,10));
    values('cost_ledger',costs?.[0],{cost_per_tenant:'EGP_piasters',cost_per_call:'EGP_piasters',cost_per_minute:'EGP_piasters',margin:'ratio'});

  }
  return json({period,generated_at:iso(end),metrics,series,breakdowns,sources});
}
