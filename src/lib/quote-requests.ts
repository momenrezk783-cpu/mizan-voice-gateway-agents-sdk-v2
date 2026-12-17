import {encryptPII,decryptPII} from './crypto';
import {InputError} from './request-validation';
import {contactLookupKey} from './secure-crm';
import {privateVoiceKey,UUID} from './voice-access';
import {createOpportunity, ensureBusinessCustomer, updateOpportunityStage, type BusinessEnv} from './business-core';
export const QUOTE_STATUSES=['new','contacting','closed'] as const;
export const QUOTE_SERVICES=['voice-start','voice-growth','voice-private','engineering','automation','legaltech','cloud','general'];
interface QuoteDetails {name:string;email:string;phone:string;organization:string;service:string;description:string}
function details(body:Record<string,unknown>):QuoteDetails {
  const value=(key:string,max:number,min=0)=>{const v=body[key];if((v===undefined||v==='')&&min===0)return '';if(typeof v!=='string'||v.trim().length<min||v.length>max)throw new InputError('Invalid quote field');return v.trim();};
  const name=value('name',80,2),email=value('email',254,3),phone=value('phone',30),organization=value('organization',120),service=value('service',30,1),description=value('description',2000,10);
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)||!QUOTE_SERVICES.includes(service)||body.consent!==true||phone&&!/^\+?[\d٠-٩۰-۹ ()-]{7,30}$/u.test(phone))throw new InputError('Invalid quote input');
  return {name,email:email.toLowerCase(),phone,organization,service,description};
}
export async function submitQuote(body:Record<string,unknown>,ip:string,env:{DB:D1Database;SESSION_SECRET:string;CONTACT_ENC_KEY:string}) {
  if(body.website)return {accepted:true}; // Honeypot: do not store or echo personal data.
  if(typeof body.requestId!=='string'||!UUID.test(body.requestId))throw new InputError('Invalid request identifier');
  const contact=details(body),now=Math.floor(Date.now()/1000);
  const rateKey=await privateVoiceKey(env.SESSION_SECRET,'quote-rate:'+ip),requestKey=await privateVoiceKey(env.SESSION_SECRET,'quote-request:'+body.requestId);
  const id=crypto.randomUUID();
  const encrypted=await encryptPII(JSON.stringify({id,...contact}),env);
  const emailKey=await privateVoiceKey(env.SESSION_SECRET,'quote-email:'+contact.email);
  const intake=(withEmail:boolean)=>env.DB.batch([
    env.DB.prepare(`INSERT INTO quote_intake_limits (rate_key,hits,reset_at,last_request)
      SELECT ?,1,?,? WHERE NOT EXISTS (SELECT 1 FROM quote_requests WHERE request_key=?)
      ON CONFLICT(rate_key) DO UPDATE SET hits=CASE WHEN reset_at<=? THEN 1 ELSE hits+1 END,
      reset_at=CASE WHEN reset_at<=? THEN excluded.reset_at ELSE reset_at END,last_request=excluded.last_request
      WHERE (reset_at<=? OR hits<5) AND NOT EXISTS (SELECT 1 FROM quote_requests WHERE request_key=?)`)
      .bind(rateKey,now+900,requestKey,requestKey,now,now,now,requestKey),
    withEmail
      ? env.DB.prepare(`INSERT OR IGNORE INTO quote_requests (id,request_key,details_enc,email_key)
          SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM quote_intake_limits WHERE rate_key=? AND last_request=?)`)
          .bind(id,requestKey,encrypted,emailKey,rateKey,requestKey)
      : env.DB.prepare(`INSERT OR IGNORE INTO quote_requests (id,request_key,details_enc)
          SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM quote_intake_limits WHERE rate_key=? AND last_request=?)`)
          .bind(id,requestKey,encrypted,rateKey,requestKey)
  ]);
  try { await intake(true); }
  catch (error) {
    // Keep intake working before migration-037 is applied; the quote still saves,
    // only the portal email link is missing until the migration runs.
    if (!/email_key|no such column/i.test(String((error as Error)?.message||error))) throw error;
    await intake(false);
  }
  const found=await env.DB.prepare(`SELECT id FROM quote_requests WHERE request_key=?`).bind(requestKey).first();
  if(!found)throw new InputError('Too many requests',429);
  // Converge website intake on the native business layer: one opportunity with
  // durable evidence, linked back to this quote row. Failure here never
  // rejects the public submission — the quote row above is authoritative and
  // always visible in the existing operator list.
  try {
    const quoteId=String((found as {id:string}).id);
    if(contact.phone&&/^01[0125]\d{8}$/.test(contact.phone)){
      const key=await contactLookupKey(env.CONTACT_ENC_KEY,'mizan-hq',contact.phone);
      const opp=await createOpportunity({DB:env.DB,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},'mizan-hq',{
        phone:contact.phone,title:`طلب عرض سعر — ${contact.service}`,
        stage:'new',sourceKind:'quote',sourceId:quoteId,sessionId:undefined,
        // A resubmission with the same requestId finds the same quote row and
        // must replay the same opportunity, never create a second one.
        idempotencyKey:`quote:${quoteId}`,
      });
      await ensureBusinessCustomer({DB:env.DB,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},'mizan-hq',contact.phone,{name:contact.name,organization:contact.organization||null,source:'quote'}).catch(()=>undefined);
      if(opp.ok){
        await env.DB.prepare(`UPDATE quote_requests SET phone_key=? WHERE id=?`).bind(key,quoteId).run().catch(()=>undefined);
      }
    }
  } catch { /* native layer unavailable or key absent: quote row still stands */ }
  return {accepted:true};
}
/**
 * Default CRM stage per quote status. `null` means "leave the opportunity stage
 * to the operator": closing a quote does not prove a won or lost deal.
 */
export const QUOTE_OPPORTUNITY_STAGES:Record<string,string|null>={new:'new',contacting:'qualified',closed:null};
export async function syncQuoteOpportunity(env:BusinessEnv,quoteId:string,quoteStatus:string,explicitStage?:string){
  const stage=explicitStage||QUOTE_OPPORTUNITY_STAGES[quoteStatus];
  if(!stage)return {ok:false,detail:'No automatic opportunity stage for this quote status; pass an explicit stage to override.',available:true};
  try{
    const opp=await env.DB.prepare(`SELECT id FROM business_opportunities WHERE tenant_slug='mizan-hq' AND source_kind='quote' AND source_id=? ORDER BY created_at LIMIT 1`).bind(quoteId).first<{id:string}>();
    if(!opp)return {ok:false,detail:'No linked opportunity.',available:true};
    return await updateOpportunityStage(env,'mizan-hq',opp.id,stage);
  }catch(error){return {ok:false,detail:String((error as Error)?.message||error).slice(0,200),available:false};}
}
/** Owner-visible tracking for the signed-in portal user: only their own email matches. */
export async function listClientQuotes(env:{DB:D1Database;SESSION_SECRET:string;CONTACT_ENC_KEY:string},email:string){
  const emailKey=await privateVoiceKey(env.SESSION_SECRET,'quote-email:'+String(email||'').trim().toLowerCase());
  let rows:{results:{id:string;details_enc:string;status:string;created_at:number;updated_at:number}[]};
  try{
    rows=await env.DB.prepare(`SELECT id,details_enc,status,created_at,updated_at FROM quote_requests WHERE email_key=? ORDER BY created_at DESC LIMIT 50`).bind(emailKey).all<{id:string;details_enc:string;status:string;created_at:number;updated_at:number}>();
  }catch(error){
    // Before migration-037 the email link does not exist yet; show nothing rather than fail.
    if(/email_key|no such column/i.test(String((error as Error)?.message||error)))return [];
    throw error;
  }
  const out:{id:string;service:string;status:string;createdAt:number;updatedAt:number}[]=[];
  for(const row of rows.results){
    let service='general';
    try{const value=JSON.parse(await decryptPII(row.details_enc,env));if(value.id===row.id&&typeof value.service==='string'&&QUOTE_SERVICES.includes(value.service))service=value.service;}catch{/* keep the safe default */}
    out.push({id:row.id,service,status:row.status,createdAt:row.created_at,updatedAt:row.updated_at});
  }
  return out;
}
export async function listQuotes(env:{DB:D1Database;CONTACT_ENC_KEY:string},status?:string){
  if(status&&!QUOTE_STATUSES.includes(status as typeof QUOTE_STATUSES[number]))throw new InputError('Invalid quote status');
  const sql=`SELECT id,details_enc,status,created_at,updated_at FROM quote_requests${status?' WHERE status=?':''} ORDER BY created_at DESC LIMIT 100`;
  const stmt=env.DB.prepare(sql);
  const rows=await (status?stmt.bind(status):stmt).all<{id:string;details_enc:string;status:string;created_at:number;updated_at:number}>();
  return Promise.all(rows.results.map(async row=>{const contact=JSON.parse(await decryptPII(row.details_enc,env));if(contact.id!==row.id)throw new Error('Quote scope mismatch');return {id:row.id,status:row.status,created_at:row.created_at,updated_at:row.updated_at,...details({...contact,consent:true})};}));
}
export async function updateQuote(db:D1Database,id:string,status:unknown){
  if(typeof status!=='string'||!QUOTE_STATUSES.includes(status as typeof QUOTE_STATUSES[number]))throw new InputError('Invalid quote status');
  const result=await db.prepare(`UPDATE quote_requests SET status=?,updated_at=unixepoch() WHERE id=?`).bind(status,id).run();
  return result.meta.changes===1;
}
