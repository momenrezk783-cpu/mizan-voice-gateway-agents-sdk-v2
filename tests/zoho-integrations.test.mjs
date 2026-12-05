import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {importTs} from './helpers/runtime.mjs';
const {zohoApi}=await importTs('src/lib/zoho/api.ts');
const core=await importTs('src/lib/zoho/connection.ts');
const {saveCallContact}=await importTs('src/lib/private-contact.ts');
const {calendarBooking}=await importTs('src/lib/operations.ts');
const auth=await importTs('src/lib/auth.ts');
const {default:worker}=await importTs('src/index.ts');
const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');
for(const file of ['schema.sql',...Array.from({length:15},(_,i)=>`migration-${String(i+1).padStart(3,'0')}.sql`)])db.exec(fs.readFileSync(file,'utf8'));
function statement(sql,params=[]) {return {bind(...p){return statement(sql,p)},async first(){return db.prepare(sql).get(...params)||null},async all(){return {results:db.prepare(sql).all(...params)}},async run(){return {meta:{changes:Number(db.prepare(sql).run(...params).changes)}}}};}
const env={DB:{prepare:statement,async batch(items){db.exec('BEGIN');try{const results=[];for(const item of items)results.push(await item.run());db.exec('COMMIT');return results;}catch(error){db.exec('ROLLBACK');throw error;}}},CONTACT_ENC_KEY:Buffer.alloc(32,12).toString('base64'),SESSION_SECRET:'zoho-test-session-secret-at-least-32-characters',TENANT_CONFIG:{get:async()=>null}};
for(const slug of ['tenant-a','tenant-b'])db.prepare('INSERT INTO tenants(id,slug,name) VALUES(?,?,?)').run(slug,slug,slug);
const creds={client_id:'client-test-example',client_secret:'secret-test-example',refresh_token:'refresh-test-example'};
const configs={crm:{module:'Leads',external_id_field:'Mizan_Reference'},desk:{org_id:'123456',department_id:'234567'},bookings:{service_id:'345678',staff_id:'456789'},billing:{org_id:'949604914'}};
const req=(path,method='GET',body,origin='https://mizanconsult.com')=>new Request('https://mizanconsult.com/api/client/'+path,{method,headers:{Origin:origin,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
let calls=[],behavior;
const fakeFetch=async(url,init={})=>{
 calls.push({url:String(url),init});
 if(behavior){const response=await behavior(String(url),init);if(response)return response;}
 const u=new URL(url);
 if(u.pathname==='/oauth/v2/token') {
  assert.equal(init.redirect,'error');assert.ok(init.signal);
  assert.equal(new URLSearchParams(init.body).get('refresh_token'),creds.refresh_token);
  const region=Object.values(core.REGIONS).find(r=>r.accounts===u.origin);
  return Response.json({access_token:'access-token-example-123',expires_in:3600,api_domain:region.api});
 }
 throw new Error('Unexpected mock request: '+u.pathname);
};
const api=(path,method='GET',body,slug='tenant-a',role='clinic_admin',origin)=>zohoApi(req(path,method,body,origin),env,slug,role,fakeFetch);
const configure=async(service,slug='tenant-a',region='us')=>{
 const r=await api('integrations/zoho/'+service,'PUT',{region,config:configs[service],credentials:creds,share_contact:true},slug);assert.equal(r.status,200,await r.text());
};
let groups=0;async function test(name,fn){calls=[];behavior=undefined;await fn();groups++;console.log('PASS '+name);}
async function session(id,slug='tenant-a',contact=true) {
 db.prepare("INSERT INTO call_sessions(id,tenant_slug,call_status)VALUES(?,?,'active')").run(id,slug);
 if(contact)await saveCallContact(env.DB,slug,id,{name:'Synthetic Customer',phone:'01012345678',email:'synthetic@example.test'},env.CONTACT_ENC_KEY);
}
await test('browser OAuth grant is consented, bound to admin and tenant, single use, and encrypted',async()=>{
 const {crmOAuth,zohoOAuthCallbackPage}=await importTs('src/lib/zoho/oauth.ts');
 const route='integrations/zoho/crm/oauth/';
 const settings={...env,ZOHO_CRM_OAUTH_CLIENT_ID:creds.client_id,ZOHO_CRM_OAUTH_CLIENT_SECRET:creds.client_secret,
  ZOHO_CRM_OAUTH_REGION:'us', ZOHO_CRM_OAUTH_REDIRECT_URI:'https://mizanconsult.com/api/client/'+route+'callback'};
 db.prepare("INSERT INTO tenants(id,slug,name)VALUES('oauth-fixture','oauth-fixture','OAuth fixture')").run();
 const actor={id:'owner',role:'clinic_admin'};
 const input={region:'us',config:configs.crm,share_contact:true};
 let exchanges=0;
 const exchange=async(url,init)=>{
  exchanges++;
  assert.equal(url,'https://accounts.zoho.com/oauth/v2/token');
  assert.equal(init.body.get('grant_type'),'authorization_code');
  assert.equal(init.body.get('code'),'grant-code-fixture');
  return Response.json({api_domain:'https://www.zohoapis.com',access_token:'access-token-fixture',refresh_token:creds.refresh_token});
 };
 const run=(step,data,who=actor,tenant='oauth-fixture',bindings=settings,origin)=>crmOAuth(req(route+step,'POST',data,origin),bindings,tenant,who,exchange);
 assert.equal((await run('start',input,actor,'oauth-fixture',env)).status,503);
 assert.equal((await run('start',input,actor,'oauth-fixture',settings,'https://evil.test')).status,403);
 assert.equal((await run('start',{...input,share_contact:false})).status,400);
 const page=zohoOAuthCallbackPage();
 assert.equal(page.headers.get('Referrer-Policy'),'no-referrer');
 const started=await run('start',input);
 assert.equal(started.status,200);
 const redirect=new URL((await started.json()).authorization_url);
 assert.equal(redirect.origin,'https://accounts.zoho.com');
 assert.equal(redirect.searchParams.get('access_type'),'offline');
 assert.equal(redirect.searchParams.get('scope'),'ZohoCRM.modules.leads.ALL');
 assert.equal(redirect.searchParams.has('client_secret'),false);
 const result={state:redirect.searchParams.get('state'),code:'grant-code-fixture'};
 assert.equal((await run('complete',result,{...actor,id:'other'})).status,409);
 assert.equal((await run('complete',result,actor,'tenant-b')).status,409);
 assert.equal((await run('complete',result)).status,200);
 assert.equal((await run('complete',result)).status,409);
 assert.equal((await run('start',input)).status,409);
 assert.equal(exchanges,1);
 const row=await core.connection(env,'oauth-fixture','crm');
 assert.equal(JSON.parse(row.config_json).external_id_field,'Mizan_Reference');
 assert.ok(row.secret_enc && !row.secret_enc.includes(creds.refresh_token));
 const token=await core.accessToken(env,'oauth-fixture','crm',fakeFetch,true);
 assert.equal(token.token,'access-token-example-123');
});
await test('Multi-DC CRM keeps regional grants isolated and preserves existing encrypted records in migration',async()=>{
 const {crmOAuth}=await importTs('src/lib/zoho/oauth.ts');
 const route='integrations/zoho/crm/oauth/';
 const settings={...env,ZOHO_CRM_OAUTH_CLIENT_ID:creds.client_id,ZOHO_CRM_OAUTH_CLIENT_SECRET:creds.client_secret,
  ZOHO_CRM_OAUTH_REGIONS:JSON.stringify(Object.fromEntries(Object.keys(core.REGIONS).map(region=>[
   region,region==='cn'?{clientId:'client-cn-fixture',clientSecret:'secret-cn-fixture'}:region==='eu'?{clientSecret:'secret-eu-fixture'}:{},
  ]))),ZOHO_CRM_OAUTH_REDIRECT_URI:'https://mizanconsult.com/api/client/'+route+'callback'};
 const actor={id:'owner',role:'clinic_admin'};
 let exchanges=0;
 for (const [region,dc] of Object.entries(core.REGIONS)) {
  const tenant='multidc-'+region;
  db.prepare("INSERT INTO tenants(id,slug,name)VALUES(?,?,?)").run(tenant,tenant,tenant);
  const exchange=async (url,init)=>{
   exchanges++;
   assert.equal(url,dc.accounts+'/oauth/v2/token');
   assert.equal(init.body.get('client_secret'),region==='eu'?'secret-eu-fixture':region==='cn'?'secret-cn-fixture':creds.client_secret);
   assert.equal(init.body.get('client_id'),region==='cn'?'client-cn-fixture':creds.client_id);
   return Response.json({api_domain:dc.api,access_token:'access-fixture',refresh_token:'refresh-fixture'});
  };
  const run=(step,input)=>crmOAuth(req(route+step,'POST',input),settings,tenant,actor,exchange);
  const input={region,config:configs.crm,share_contact:true};
  const start=async()=>new URL((await (await run('start',input)).json()).authorization_url);
  let authorization=await start();
  assert.equal(authorization.origin,region==='cn'?dc.accounts:core.REGIONS.us.accounts);
  if(region==='eu') {
   const wrong=await run('complete',{state:authorization.searchParams.get('state'),code:'code-fixture',
    location:'us',accountsServer:core.REGIONS.us.accounts});
   assert.equal(wrong.status,400);
   assert.equal(exchanges,1);
   authorization=await start();
  }
  const result=await run('complete',{state:authorization.searchParams.get('state'),code:'code-fixture',
   location:region,accountsServer:dc.accounts});
  assert.equal(result.status,200,await result.text());
  assert.equal((await core.connection(env,tenant,'crm')).region,region);
 }
 assert.equal(exchanges,Object.keys(core.REGIONS).length);
 const migration=new DatabaseSync(':memory:');
 try {
  migration.exec('CREATE TABLE tenants(slug TEXT PRIMARY KEY);CREATE TABLE call_sessions(id TEXT PRIMARY KEY);');
  migration.exec(fs.readFileSync('migration-008.sql','utf8'));
  migration.exec("INSERT INTO tenants VALUES ('existing'); INSERT INTO zoho_integrations VALUES ('existing','crm','eu','{}','encrypted-fixture','revision',1,123)");
  const query="SELECT * FROM zoho_integrations WHERE tenant_slug='existing'";
  const before=migration.prepare(query).get();
  migration.exec(fs.readFileSync('migration-015.sql','utf8'));
  assert.deepEqual(migration.prepare(query).get(),before);
 } finally {migration.close();}
});
await test('repeatable migration, disabled defaults, role and Origin checks, bounded JSON',async()=>{
 assert.equal((await api('integrations/zoho/crm')).status,200);
 assert.equal((await (await api('integrations/zoho/crm')).json()).integration,null);
 assert.equal((await api('integrations/zoho/crm','PUT',{},'tenant-a','viewer')).status,403);
 assert.equal((await api('integrations/zoho/crm','PUT',{},'tenant-a','clinic_admin','https://evil.test')).status,403);
 assert.equal((await api('integrations/zoho/crm','PUT',{...configs.crm})).status,400);
 assert.equal((await api('integrations/zoho/crm','PUT',{region:'https://evil.test',config:configs.crm,credentials:creds,share_contact:true})).status,400);
 assert.equal((await api('integrations/zoho/crm','PUT',{region:'us',config:{...configs.crm,external_id_field:'Email'},credentials:creds,share_contact:true})).status,400);
 assert.equal((await api('integrations/zoho/crm','PUT',{region:'us',config:{...configs.crm,url:'https://evil.test'},credentials:creds,share_contact:true})).status,400);
 assert.equal((await api('integrations/zoho/crm','PUT',{padding:'x'.repeat(17000)})).status,413);
 assert.equal(calls.length,0,'setup/validation never sends provider requests');
});
await test('encrypted write-only credentials, tenant separation, refresh cache, verify forces refresh',async()=>{
 await configure('crm');
 const stored=db.prepare("SELECT * FROM zoho_integrations WHERE tenant_slug='tenant-a' AND service='crm'").get();
 assert.ok(!stored.secret_enc.includes(creds.refresh_token));
 const visible=await (await api('integrations/zoho/crm')).text();
 for(const value of Object.values(creds))assert.ok(!visible.includes(value));
 assert.equal((await (await api('integrations/zoho/crm','GET',undefined,'tenant-b')).json()).integration,null);
 await core.accessToken(env,'tenant-a','crm',fakeFetch);await core.accessToken(env,'tenant-a','crm',fakeFetch);
 assert.equal(calls.length,1,'fresh encrypted token reused');
 assert.equal((await api('integrations/zoho/crm/verify','POST')).status,200);assert.equal(calls.length,2);
 assert.equal((await api('integrations/zoho/crm','PUT',{region:'us',config:configs.crm,share_contact:true})).status,200,'blank secrets retain stored grant');
 assert.equal((await api('integrations/zoho/crm','PUT',{region:'eu',config:configs.crm,share_contact:true})).status,400,'region changes require new credentials');
});
await test('refresh rejection, wrong-region domain, disconnect during refresh and oversized response are safe',async()=>{
 behavior=async()=>Response.json({access_token:'access-token-example-123',expires_in:3600,api_domain:'https://evil.test'});
 assert.equal((await api('integrations/zoho/crm/verify','POST')).status,409);
 behavior=async()=>Response.json({error:creds.client_secret}, {status:400});
 const rejected=await api('integrations/zoho/crm/verify','POST');assert.equal(rejected.status,409);assert.ok(!(await rejected.text()).includes(creds.client_secret));
 behavior=async()=>new Response('x'.repeat(262145));assert.equal((await api('integrations/zoho/crm/verify','POST')).status,502);
 behavior=async()=>{await core.disconnect(env,'tenant-a','crm');return Response.json({access_token:'access-token-example-123',expires_in:3600,api_domain:core.REGIONS.us.api});};
 assert.equal((await api('integrations/zoho/crm/verify','POST')).status,409);
 assert.equal(db.prepare("SELECT secret_enc FROM zoho_integrations WHERE tenant_slug='tenant-a' AND service='crm'").get().secret_enc,null);
 await configure('crm');
});
let crmPayload,crmRef;
await test('CRM uses confirmed form only, stable unique external ID, no transcript and replay-safe export',async()=>{
 await session('crm-success');await session('no-contact','tenant-a',false);await session('foreign-call','tenant-b');
 assert.equal((await api('sessions/no-contact/zoho/crm','POST',{confirm:true})).status,409);
 assert.equal((await api('sessions/foreign-call/zoho/crm','POST',{confirm:true})).status,404);
 assert.equal((await api('sessions/crm-success/zoho/crm','POST',{confirm:false})).status,400);
 behavior=async(url,init)=>{
  if(url.endsWith('/Leads/upsert')) {crmPayload=JSON.parse(init.body);crmRef=crmPayload.data[0].Mizan_Reference;return Response.json({data:[{status:'success',code:'SUCCESS',details:{id:'111111'}}]});}
 };
 const response=await api('sessions/crm-success/zoho/crm','POST',{confirm:true});assert.equal(response.status,200);assert.equal((await response.json()).external_id,'111111');
 assert.deepEqual(crmPayload.duplicate_check_fields,['Mizan_Reference']);assert.deepEqual(crmPayload.trigger,[]);
 assert.equal(crmPayload.data[0].Phone,'+201012345678');assert.equal(crmPayload.data[0].Last_Name,'Synthetic Customer');assert.match(crmRef,/^mizan_[a-f0-9]{64}$/);
 assert.ok(!crmPayload.data[0].Description.includes('Synthetic Customer'));
 const count=calls.length;
 assert.equal((await (await api('sessions/crm-success/zoho/crm','POST',{confirm:true})).json()).replayed,true);
 assert.equal(calls.length,count);
 const ledger=JSON.stringify(db.prepare('SELECT * FROM zoho_exports').all());assert.doesNotMatch(ledger,/Synthetic|01012345678|refresh-test|access-token/);
});
await test('ambiguous CRM timeout stays pending; explicit reconciliation validates external reference',async()=>{
 await session('crm-timeout');let pendingRef;
 behavior=async(url,init)=>{if(url.endsWith('/Leads/upsert')){pendingRef=JSON.parse(init.body).data[0].Mizan_Reference;throw new Error('provider accepted then lost response');}};
 assert.equal((await api('sessions/crm-timeout/zoho/crm','POST',{confirm:true})).status,202);
 const count=calls.length;assert.equal((await api('sessions/crm-timeout/zoho/crm','POST',{confirm:true})).status,202);assert.equal(calls.length,count);
 behavior=async()=>Response.json({data:[{id:'222222',Mizan_Reference:'other-tenant'}]});
 assert.equal((await api('sessions/crm-timeout/zoho/crm/reconcile','POST',{confirm:true,external_id:'222222'})).status,409);
 behavior=async()=>Response.json({data:[{id:'222222',Mizan_Reference:pendingRef}]});
 assert.equal((await api('sessions/crm-timeout/zoho/crm/reconcile','POST',{confirm:true,external_id:'222222'})).status,200);
});
await test('concurrent exports claim one write, missing success ID stays pending',async()=>{
 await session('crm-concurrent');let writes=0;
 behavior=async(url)=>{if(url.endsWith('/Leads/upsert')){writes++;return Response.json({data:[{status:'success',code:'SUCCESS',details:{id:'333333'}}]});}};
 const responses=await Promise.all([api('sessions/crm-concurrent/zoho/crm','POST',{confirm:true}),api('sessions/crm-concurrent/zoho/crm','POST',{confirm:true})]);
 assert.equal(writes,1);assert.ok(responses.every(r=>[200,202].includes(r.status)));
 await session('crm-no-confirm');behavior=async()=>Response.json({data:[{status:'error',message:creds.client_secret}]});
 const missing=await api('sessions/crm-no-confirm/zoho/crm','POST',{confirm:true});assert.equal(missing.status,202);assert.ok(!(await missing.text()).includes(creds.client_secret));
});
await test('Desk EU OAuth accepts the regional API domain and sends tickets to the Desk host',async()=>{
 await configure('desk','tenant-a','eu');await session('desk-success');let ticket;
 behavior=async()=>Response.json({access_token:'desk-access-token-123',expires_in:3600,api_domain:core.REGIONS.us.api});
 assert.equal((await api('integrations/zoho/desk/verify','POST')).status,409,'Desk rejects another region');
 behavior=async()=>Response.json({access_token:'desk-access-token-123',expires_in:3600,api_domain:core.REGIONS.eu.desk});
 assert.equal((await api('integrations/zoho/desk/verify','POST')).status,200,'Desk still accepts its own regional domain');
 behavior=async(url,init)=>{
  if(url.endsWith('/oauth/v2/token'))return Response.json({access_token:'desk-access-token-123',expires_in:3600,api_domain:core.REGIONS.eu.api});
  if(url.endsWith('/api/v1/tickets')) {
   assert.ok(url.startsWith('https://desk.zoho.eu/'));assert.equal(new Headers(init.headers).get('orgId'),'123456');ticket=JSON.parse(init.body);
   return Response.json({id:'444444'});
  }
 };
 assert.equal((await api('integrations/zoho/desk/verify','POST')).status,200);
 const beforeExport=calls.length;
 assert.equal((await api('sessions/desk-success/zoho/desk','POST',{confirm:true})).status,200);
 assert.equal(calls.length,beforeExport+1,'Desk reuses the cached shared-grant token');
 assert.equal(ticket.departmentId,'234567');assert.equal(ticket.contact.lastName,'Synthetic Customer');assert.equal(ticket.contact.email,'synthetic@example.test');
 const n=calls.length;await api('sessions/desk-success/zoho/desk','POST',{confirm:true});assert.equal(calls.length,n);
 await session('desk-pending');let description;
 behavior=async(url,init)=>{if(url.endsWith('/tickets')){description=JSON.parse(init.body).description;return Response.json({id:123});}};
 assert.equal((await api('sessions/desk-pending/zoho/desk','POST',{confirm:true})).status,202,'unsafe numeric IDs are not rounded into references');
 behavior=async()=>Response.json({id:'555555',description});
 assert.equal((await api('sessions/desk-pending/zoho/desk/reconcile','POST',{confirm:true,external_id:'555555'})).status,200);
});
await test('401 invalidates only the rejected cached token; refresh and replacement cannot resurrect old credentials',async()=>{
 const access=await core.accessToken(env,'tenant-a','crm',fakeFetch);
 behavior=async()=>Response.json({error:creds.client_secret},{status:401});
 await assert.rejects(core.zohoRequest(env,access,'/crm/v8/Leads/111111',{method:'GET'},fakeFetch),/zoho_auth_rejected/);
 behavior=undefined;const before=calls.length;await core.accessToken(env,'tenant-a','crm',fakeFetch);assert.equal(calls.length,before+1);
 await configure('crm');
 await assert.rejects(core.zohoRequest(env,access,'/crm/v8/Leads/111111',{method:'GET'},fakeFetch),/zoho_connection_changed/);
 assert.equal((await api('sessions/crm-success/zoho/crm','POST',{confirm:true})).status,409,'changed destination cannot silently receive a duplicate');
});
await test('Bookings bridge refreshes OAuth, normalizes availability and uses existing durable booking confirmation',async()=>{
 db.prepare("INSERT INTO calendar_integrations(tenant_slug,provider,config_json,secret_enc) VALUES('tenant-a','calcom','{\"event_type_id\":123}','old-encrypted-secret')").run();
 await configure('bookings','tenant-a','ca');
 const cfg=JSON.parse(db.prepare("SELECT config_json FROM calendar_integrations WHERE tenant_slug='tenant-a'").get().config_json);assert.equal(cfg.oauth_connection,true);assert.equal(cfg.host,'www.zohoapis.ca');
 behavior=async(url,init)=>{
  if(url.includes('/availableslots?')) {
   const u=new URL(url);assert.equal(u.searchParams.get('service_id'),'345678');assert.equal(u.searchParams.get('selected_date'),'10-Dec-2026 00:00:00');
   return Response.json({response:{status:'success',returnvalue:{data:['10:00','10:30'],time_zone:'Africa/Cairo'}}});
  }
  if(url.endsWith('/appointment')) {
   assert.equal(init.body.get('staff_id'),'456789');assert.equal(new Headers(init.headers).get('Authorization'),'Zoho-oauthtoken access-token-example-123');
   return Response.json({response:{status:'success',returnvalue:{status:'confirmed',booking_id:'booking-ca-123'}}});
  }
 };
 assert.equal((await api('integrations/zoho/bookings/availability?date=2026-02-30')).status,400);
 const available=await api('integrations/zoho/bookings/availability?date=2026-12-10');assert.deepEqual((await available.json()).slots,['10:00','10:30']);
 await session('booking-call');
 const oldFetch=globalThis.fetch;globalThis.fetch=fakeFetch;
 try {
  const result=await calendarBooking(env,'tenant-a','booking-call','booking-key',{name:'Synthetic Customer',phone:'01012345678',email:'synthetic@example.test',date:'2026-12-10',time:'10:00'});
  assert.equal(result.ok,true);assert.equal(result.externalId,'booking-ca-123');
  const n=calls.length;assert.equal((await calendarBooking(env,'tenant-a','booking-call','booking-key',{})).ok,false);
  assert.equal((await calendarBooking(env,'tenant-a','booking-call','booking-key',{name:'Synthetic Customer',phone:'01012345678',date:'2026-12-10',time:'10:00'})).ok,true);assert.equal(calls.length,n);
 }finally{globalThis.fetch=oldFetch;}
 assert.equal((await api('integrations/zoho/bookings','DELETE')).status,200);
 assert.equal(db.prepare("SELECT provider FROM calendar_integrations WHERE tenant_slug='tenant-a'").get().provider,'calcom');
 assert.equal(db.prepare("SELECT secret_enc FROM calendar_integrations WHERE tenant_slug='tenant-a'").get().secret_enc,'old-encrypted-secret');
 assert.equal(db.prepare("SELECT * FROM zoho_calendar_backup WHERE tenant_slug='tenant-a'").get(),undefined);
 assert.equal((await api('integrations/zoho/bookings/verify','POST')).status,409);
 await configure('bookings','tenant-b');await core.disconnect(env,'tenant-b','bookings');
 assert.equal(db.prepare("SELECT * FROM calendar_integrations WHERE tenant_slug='tenant-b'").get(),undefined);
 await configure('bookings');
 db.prepare("UPDATE calendar_integrations SET provider='webhook',config_json='{\"url\":\"https://calendar.example.test/book\"}' WHERE tenant_slug='tenant-a'").run();
 await core.disconnect(env,'tenant-a','bookings');
 assert.equal(db.prepare("SELECT provider FROM calendar_integrations WHERE tenant_slug='tenant-a'").get().provider,'webhook','disconnect must preserve a manually selected replacement');
});
await test('actual Worker requires signed session, rejects cross-tenant admin URLs and exposes no secrets',async()=>{
  const path='https://mizanconsult.com/api/client/integrations/zoho/crm';
  assert.equal((await worker.fetch(new Request(path),env,{waitUntil(){}})).status,401);
  const cookie=(await auth.createSessionResponse({id:'u',email:'operator@example.test',role:'clinic_admin',tenantSlug:'tenant-b'},env)).split(';')[0];
  const response=await worker.fetch(new Request(path,{headers:{Cookie:cookie}}),env,{waitUntil(){}});
  assert.equal(response.status,200);assert.equal((await response.json()).integration,null);
  assert.equal((await worker.fetch(new Request('https://mizanconsult.com/api/admin/tenants/tenant-a/integrations/zoho/crm',{headers:{Cookie:cookie}}),env,{waitUntil(){}})).status,403);
  const admin=(await auth.createSessionResponse({id:'admin',email:'admin@example.test',role:'super_admin',tenantSlug:'tenant-a'},env)).split(';')[0];
  const adminResponse=await worker.fetch(new Request('https://mizanconsult.com/api/admin/tenants/tenant-a/integrations/zoho/crm',{headers:{Cookie:admin}}),env,{waitUntil(){}});
  assert.equal(adminResponse.status,200);assert.doesNotMatch(await adminResponse.text(),/secret-test|refresh-test|access-token/);
  const previousFetch=globalThis.fetch;globalThis.fetch=fakeFetch;
  try {
   const verified=await worker.fetch(new Request('https://mizanconsult.com/api/client/integrations/zoho/crm/verify',{method:'POST',headers:{Cookie:admin,Origin:'https://mizanconsult.com','Content-Type':'application/json'},body:'{}'}),env,{waitUntil(){}});
   assert.equal(verified.status,200,'actual Worker mutation guard accepts the portal JSON envelope');
  }finally{globalThis.fetch=previousFetch;}
  const history=await (await api('integrations/zoho/exports','GET',undefined,'tenant-b')).json();assert.equal(history.results.length,0);
  db.prepare("DELETE FROM call_sessions WHERE id='crm-success'").run();
  assert.equal(db.prepare("SELECT * FROM zoho_exports WHERE session_id='crm-success'").get(),undefined,'session retention also removes its Zoho export ledger');
});
await test('Billing config validation: org_id required, rejects unknown fields',async()=>{
  assert.equal((await api('integrations/zoho/billing','PUT',{region:'us',config:{org_id:'949604914'},credentials:creds,share_contact:true})).status,200);
  assert.equal((await api('integrations/zoho/billing','PUT',{region:'us',config:{org_id:'949604914',extra:'x'},credentials:creds,share_contact:true})).status,400);
  assert.equal((await api('integrations/zoho/billing','PUT',{region:'us',config:{not_org_id:'949604914'},credentials:creds,share_contact:true})).status,400);
  assert.equal((await api('integrations/zoho/billing','PUT',{region:'us',config:{org_id:'not-numeric'},credentials:creds,share_contact:true})).status,400);
});
await test('Billing draft creation, review, approve, reject flow with tenant isolation',async()=>{
  await configure('billing');
  await session('billing-draft');
  let draft;
  behavior=async(url,init)=>{
   if(url.endsWith('/books/v3/invoices')) {
    draft=JSON.parse(init.body);
    return Response.json({invoice:{invoice_id:'777777'}});
   }
  };
  const created=await api('sessions/billing-draft/zoho/billing','POST',{});assert.equal(created.status,200);
  const createdJson=await created.json();assert.equal(createdJson.status,'draft');assert.ok(createdJson.invoice);assert.equal(createdJson.external_id,'777777');
  assert.equal(draft.customer_name,'Synthetic Customer');assert.equal(draft.status,'draft');
  assert.match(createdJson.invoice.custom_fields[0].value,/^mizan_[a-f0-9]{64}$/);
  const replay=await api('sessions/billing-draft/zoho/billing','POST',{});assert.equal(replay.status,200);assert.equal((await replay.json()).replayed,true);
  assert.equal((await api('sessions/billing-draft/zoho/billing/review','POST',{reviewer_id:'reviewer-1'})).status,200);
  const approved=await api('sessions/billing-draft/zoho/billing/approve','POST',{reviewer_id:'reviewer-1'});const approvedJson=await approved.json();assert.equal(approved.status,200);assert.equal(approvedJson.status,'sent');assert.equal(approvedJson.external_id,'777777');
  const status=await api('sessions/billing-draft/zoho/billing','GET');assert.equal((await status.json()).billing.status,'sent');
  await session('billing-reject','tenant-a');
  await api('sessions/billing-reject/zoho/billing','POST',{});assert.equal((await api('sessions/billing-reject/zoho/billing/review','POST',{reviewer_id:'reviewer-2'})).status,200);
  assert.equal((await api('sessions/billing-reject/zoho/billing/reject','POST',{reviewer_id:'reviewer-2'})).status,200);
  assert.equal((await (await api('sessions/billing-reject/zoho/billing','GET')).json()).billing.status,'cancelled');
  assert.equal((await (await api('sessions/billing-draft/zoho/billing','GET',undefined,'tenant-b')).json()).billing,null,'tenant isolation');
});
await test('Billing role enforcement: only admins can review/approve/reject',async()=>{
  await configure('billing','tenant-a');
  await session('billing-role');
  assert.equal((await api('sessions/billing-role/zoho/billing/review','POST',{reviewer_id:'u'},'tenant-a','viewer')).status,403);
  assert.equal((await api('sessions/billing-role/zoho/billing/approve','POST',{reviewer_id:'u'},'tenant-a','viewer')).status,403);
  assert.equal((await api('sessions/billing-role/zoho/billing/reject','POST',{reviewer_id:'u'},'tenant-a','viewer')).status,403);
  assert.equal((await api('sessions/billing-role/zoho/billing','GET',undefined,'tenant-a','viewer')).status,403);
});
await test('Billing verify forces token refresh',async()=>{
  await configure('billing');
  await core.accessToken(env,'tenant-a','billing',fakeFetch);await core.accessToken(env,'tenant-a','billing',fakeFetch);
  assert.equal(calls.length,1,'cached token reused');
  assert.equal((await api('integrations/zoho/billing/verify','POST')).status,200);assert.equal(calls.length,2,'verify forces refresh');
});
db.close();console.log(`Zoho integrations: ${groups} groups passed; real SQLite and Worker routing, mocked provider I/O only.`);
