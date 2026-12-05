import {encryptPII, decryptPII} from '../crypto';
import {InputError} from '../request-validation';

export type ZohoService = 'crm' | 'desk' | 'bookings' | 'billing';
export interface ZohoEnv { DB: D1Database; CONTACT_ENC_KEY: string }
export const REGIONS = {
 us: {accounts:'https://accounts.zoho.com', api:'https://www.zohoapis.com', desk:'https://desk.zoho.com'},
 eu: {accounts:'https://accounts.zoho.eu', api:'https://www.zohoapis.eu', desk:'https://desk.zoho.eu'},
 in: {accounts:'https://accounts.zoho.in', api:'https://www.zohoapis.in', desk:'https://desk.zoho.in'},
 au: {accounts:'https://accounts.zoho.com.au', api:'https://www.zohoapis.com.au', desk:'https://desk.zoho.com.au'},
 jp: {accounts:'https://accounts.zoho.jp', api:'https://www.zohoapis.jp', desk:'https://desk.zoho.jp'},
 ca: {accounts:'https://accounts.zohocloud.ca', api:'https://www.zohoapis.ca', desk:'https://desk.zohocloud.ca'},
 uk: {accounts:'https://accounts.zoho.uk', api:'https://www.zohoapis.uk', desk:null},
 sa: {accounts:'https://accounts.zoho.sa', api:'https://www.zohoapis.sa', desk:null},
 cn: {accounts:'https://accounts.zoho.com.cn', api:'https://www.zohoapis.com.cn', desk:null}
} as const;
export type ZohoRegion = keyof typeof REGIONS;
export interface Connection {
 tenant_slug:string; service:ZohoService; region:ZohoRegion;
 config_json:string; secret_enc:string|null; revision:string; enabled:number;
}
interface Credentials {
 tenant:string; service:ZohoService; region:ZohoRegion;
 client_id:string; client_secret:string; refresh_token:string;
 access_token?:string; expires_at?:number; api_domain?:string;
}
export class ZohoError extends Error {
 constructor(public code:string, public status=502) { super(code); }
}
export function serviceName(value:string): ZohoService {
  if(value!=='crm' && value!=='desk' && value!=='bookings' && value!=='billing')throw new InputError('Unsupported Zoho service');
  return value;
}
export function regionName(value:unknown): ZohoRegion {
 if(typeof value!=='string'||!Object.hasOwn(REGIONS,value))throw new InputError('Unsupported Zoho region');
 return value as ZohoRegion;
}
export const validId = (v:unknown): v is string => typeof v==='string' && /^[1-9]\d{0,39}$/.test(v);
export function assertServiceRegion(service: ZohoService, region: ZohoRegion) {
 if(service !== 'crm' && REGIONS[region].desk === null) throw new InputError('This Zoho region currently supports CRM only');
}
export function validateConfig(service:ZohoService, body:Record<string,unknown>): Record<string,string> {
  const config=body.config;
  if(!config||typeof config!=='object'||Array.isArray(config))throw new InputError('Zoho config required');
  const c=config as Record<string,unknown>;
  const allowed=service==='crm'?['module','external_id_field']:service==='desk'?['org_id','department_id']:service==='bookings'?['service_id','staff_id']:['org_id'];
  if(Object.keys(c).some(k=>!allowed.includes(k)))throw new InputError('Unknown Zoho config field');
  if(service==='crm') {
   if(!['Leads','Contacts'].includes(String(c.module)) || typeof c.external_id_field!=='string' || !/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(c.external_id_field) || ['Last_Name','First_Name','Phone','Mobile','Email','Company','Description','id','Owner'].includes(c.external_id_field))throw new InputError('CRM requires Leads/Contacts and a dedicated unique external ID field');
   return {module:String(c.module),external_id_field:c.external_id_field};
  }
  if(!allowed.every(k=>validId(c[k])))throw new InputError('Zoho numeric IDs must be strings');
  return Object.fromEntries(allowed.map(k=>[k,String(c[k])]));
}
function secretField(v:unknown): v is string { return typeof v==='string' && v.length>=8 && v.length<=4096 && !/[\r\n\x00]/.test(v); }
export async function connection(env:ZohoEnv,slug:string,service:ZohoService):Promise<Connection> {
 const row=await env.DB.prepare('SELECT * FROM zoho_integrations WHERE tenant_slug=? AND service=? AND enabled=1').bind(slug,service).first<Connection>();
 if(!row?.secret_enc)throw new ZohoError('zoho_not_connected',409);
 assertServiceRegion(service,regionName(row.region));return row;
}
async function credentials(env:ZohoEnv,row:Connection):Promise<Credentials> {
 const c=JSON.parse(await decryptPII(row.secret_enc!,env)) as Credentials;
 if(c.tenant!==row.tenant_slug||c.service!==row.service||c.region!==row.region)throw new ZohoError('zoho_credential_scope_mismatch',409);
 if(!secretField(c.client_id)||!secretField(c.client_secret)||!secretField(c.refresh_token))throw new ZohoError('zoho_credentials_invalid',409);
 return c;
}
export async function saveConnection(env:ZohoEnv,slug:string,service:ZohoService,body:Record<string,unknown>, mode?: "first-link") {
 if(Object.keys(body).some(k=>!['region','config','credentials','share_contact'].includes(k)) || body.share_contact!==true)throw new InputError('Explicit share_contact consent is required');
 const region=regionName(body.region), config=validateConfig(service,body);
 assertServiceRegion(service,region);
 let c:Credentials;
 if(body.credentials===undefined) {
  const old=await connection(env,slug,service);
  if(old.region!==region)throw new InputError('New credentials required when changing region');
  c=await credentials(env,old);
 } else {
  const b=body.credentials as Record<string,unknown>;
  if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['client_id','client_secret','refresh_token'].includes(k))||!secretField(b.client_id)||!secretField(b.client_secret)||!secretField(b.refresh_token))throw new InputError('Client ID, client secret and refresh token required');
  c={tenant:slug,service,region,client_id:b.client_id,client_secret:b.client_secret,refresh_token:b.refresh_token};
 }
 // Each setup edit invalidates in-flight exports and cached access tokens.
 delete c.access_token;delete c.expires_at;delete c.api_domain;
 const revision=crypto.randomUUID(),encrypted=await encryptPII(JSON.stringify(c),env);
 const conflict=mode==="first-link"
  ? "WHERE zoho_integrations.enabled=0"
  : "";
 const writes=[env.DB.prepare(`INSERT INTO zoho_integrations(tenant_slug,service,region,config_json,secret_enc,revision) VALUES(?,?,?,?,?,?)
 ON CONFLICT(tenant_slug,service) DO UPDATE SET region=excluded.region,config_json=excluded.config_json,secret_enc=excluded.secret_enc,revision=excluded.revision,enabled=1,updated_at=unixepoch() ${conflict}`)
 .bind(slug,service,region,JSON.stringify(config),encrypted,revision)];
 if(service==='bookings') {
  writes.push(env.DB.prepare(`INSERT OR IGNORE INTO zoho_calendar_backup(tenant_slug,provider,config_json,secret_enc,enabled)
  SELECT tenant_slug,provider,config_json,secret_enc,enabled FROM calendar_integrations
  WHERE tenant_slug=? AND NOT (provider='zoho' AND coalesce(json_extract(config_json,'$.oauth_connection'),0)=1)`).bind(slug));
  const marker=await encryptPII(JSON.stringify({tenant:slug,key:''}),env);
  writes.push(env.DB.prepare(`INSERT INTO calendar_integrations(tenant_slug,provider,config_json,secret_enc) VALUES(?,'zoho',?,?)
  ON CONFLICT(tenant_slug) DO UPDATE SET provider='zoho',config_json=excluded.config_json,secret_enc=excluded.secret_enc,enabled=1,updated_at=unixepoch()`)
  .bind(slug,JSON.stringify({...config,host:new URL(REGIONS[region].api).hostname,oauth_connection:true,connection_revision:revision}),marker));
 }
 const [result]=await env.DB.batch(writes);
 if(mode==="first-link"&&result.meta.changes!==1)throw new ZohoError("zoho_oauth_already_connected",409);
}
export async function disconnect(env:ZohoEnv,slug:string,service:ZohoService) {
 const writes=[env.DB.prepare('UPDATE zoho_integrations SET enabled=0,secret_enc=NULL,revision=?,updated_at=unixepoch() WHERE tenant_slug=? AND service=?').bind(crypto.randomUUID(),slug,service)];
 if(service==='bookings') {
  writes.push(env.DB.prepare(`INSERT INTO calendar_integrations(tenant_slug,provider,config_json,secret_enc,enabled)
  SELECT b.tenant_slug,b.provider,b.config_json,b.secret_enc,b.enabled FROM zoho_calendar_backup b WHERE b.tenant_slug=?
  AND EXISTS(SELECT 1 FROM calendar_integrations c WHERE c.tenant_slug=b.tenant_slug AND c.provider='zoho' AND json_extract(c.config_json,'$.oauth_connection')=1)
  ON CONFLICT(tenant_slug) DO UPDATE SET provider=excluded.provider,config_json=excluded.config_json,secret_enc=excluded.secret_enc,enabled=excluded.enabled,updated_at=unixepoch()`).bind(slug));
  writes.push(env.DB.prepare("DELETE FROM calendar_integrations WHERE tenant_slug=? AND provider='zoho' AND json_extract(config_json,'$.oauth_connection')=1").bind(slug));
  writes.push(env.DB.prepare('DELETE FROM zoho_calendar_backup WHERE tenant_slug=?').bind(slug));
 }
 await env.DB.batch(writes);
}
/** Bounded provider JSON; never propagate arbitrary provider bodies or messages. */
export async function providerJson(response:Response):Promise<any> {
 const reader=response.body?.getReader();if(!reader)throw new ZohoError('zoho_invalid_response');
 const parts:Uint8Array[]=[];let size=0;
 try {for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>262144){await reader.cancel();throw new ZohoError('zoho_response_too_large');}parts.push(value);}}
 finally {reader.releaseLock();}
 const bytes=new Uint8Array(size);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.length;}
 try{return JSON.parse(new TextDecoder().decode(bytes));}catch{throw new ZohoError('zoho_invalid_response');}
}
export interface Access {row:Connection;token:string;origin:string}
export async function assertCurrent(env:ZohoEnv,access:Access) {
 const row=await connection(env,access.row.tenant_slug,access.row.service);
 if(row.revision!==access.row.revision)throw new ZohoError('zoho_connection_changed',409);
}
export async function accessToken(env:ZohoEnv,slug:string,service:ZohoService,fetcher:typeof fetch=fetch,forceRefresh=false):Promise<Access> {
 const row=await connection(env,slug,service), c=await credentials(env,row),region=REGIONS[row.region];
 const expected=service==='desk'?region.desk:region.api;
 if(!expected)throw new ZohoError('zoho_region_unsupported',400);
 // A shared CRM/Desk grant can report the regional Zoho API domain.
 const validDomain=(domain:unknown)=>domain===expected || (service==='desk' && domain===region.api);
 if(!forceRefresh && c.access_token && validDomain(c.api_domain) && (c.expires_at??0)>Date.now()+60000)return {row,token:c.access_token,origin:expected};
 let response:Response;
 try {response=await fetcher(region.accounts+'/oauth/v2/token',{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',client_id:c.client_id,client_secret:c.client_secret,refresh_token:c.refresh_token})});}
 catch {throw new ZohoError('zoho_token_unavailable');}
 if(!response.ok){await response.body?.cancel();throw new ZohoError('zoho_token_rejected',409);}
 const data=await providerJson(response);
 if(!secretField(data.access_token) || !Number.isFinite(data.expires_in) || data.expires_in<120 || data.expires_in>86400 || !validDomain(data.api_domain))throw new ZohoError('zoho_token_region_or_response_invalid',409);
 c.access_token=data.access_token;c.expires_at=Date.now()+data.expires_in*1000;c.api_domain=data.api_domain;
 const encrypted=await encryptPII(JSON.stringify(c),env);
 // CAS prevents token refresh from resurrecting a deleted/replaced connection.
 await env.DB.prepare('UPDATE zoho_integrations SET secret_enc=? WHERE tenant_slug=? AND service=? AND revision=? AND secret_enc=? AND enabled=1').bind(encrypted,slug,service,row.revision,row.secret_enc).run();
 const access={row,token:c.access_token!,origin:expected};await assertCurrent(env,access);return access;
}
export async function zohoRequest(env:ZohoEnv,access:Access,path:string,init:RequestInit,fetcher:typeof fetch=fetch):Promise<any> {
 // Provider paths are assembled in code, never supplied by a URL/body from a user.
 if(!path.startsWith('/')||path.startsWith('//')||/[\\\r\n]/.test(path)||new URL(path,access.origin).origin!==access.origin)throw new ZohoError('zoho_invalid_path',400);
 await assertCurrent(env,access);
 const headers=new Headers(init.headers);headers.set('Authorization','Zoho-oauthtoken '+access.token);
 let response:Response;
 try {response=await fetcher(access.origin+path,{...init,headers,redirect:'error',signal:AbortSignal.timeout(8000)});}
 catch {throw new ZohoError('zoho_network_or_timeout');}
 if(!response.ok) {
  await response.body?.cancel();
  if(response.status===401) {
   // Invalidate only this rejected token, preserving concurrent setup/refresh.
   const row=await connection(env,access.row.tenant_slug,access.row.service);
   if(row.revision===access.row.revision) {
    const c=await credentials(env,row);
    if(c.access_token===access.token) {
     delete c.access_token;delete c.expires_at;delete c.api_domain;
     const encrypted=await encryptPII(JSON.stringify(c),env);
     await env.DB.prepare('UPDATE zoho_integrations SET secret_enc=? WHERE tenant_slug=? AND service=? AND revision=? AND secret_enc=? AND enabled=1').bind(encrypted,row.tenant_slug,row.service,row.revision,row.secret_enc).run();
    }
   }
  }
  throw new ZohoError(response.status===429?'zoho_rate_limited':response.status===401?'zoho_auth_rejected':'zoho_request_failed');
 }
 return providerJson(response);
}
