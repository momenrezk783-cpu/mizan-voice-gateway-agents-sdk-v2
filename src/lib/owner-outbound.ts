import { decryptPII, encryptPII } from "./crypto";
import { currentChatRole, type ChatActor } from "./runtime-context";
import { tenantSubscriptionAccess, type CustomerChannelAccessEnv } from "./customer-messaging/access";
import { deliverCustomerReply, enabledChannel } from "./customer-messaging/providers";
import { unconfiguredMailer } from "./mail/unconfigured";
import { normalizeMessage } from "./mail/types";

export interface OutboundEnv extends CustomerChannelAccessEnv {
  CONTACT_ENC_KEY?: string;
  ENVIRONMENT?: string;
  MIZAN_BUSINESS_MAIL_ENABLED?: string;
}
type OutboundInput = { channel: "messenger" | "email"; recipient: string; text: string; subject?: string };
type RecipientRow = { thread_id: string; channel_id: string; revision: string; asset_id: string; credential_enc: string; body_enc: string; event_id: string };
type OutboundRow = { id:string; channel:string; state:string; payload_enc:string|null; provider_receipt:string|null; created_at:number; updated_at:number };
const permitted = async (env:OutboundEnv,slug:string,actor:ChatActor) =>
  slug==="mizan-hq" && actor.channel==="dashboard" && actor.role==="platform_owner" &&
  !!env.CONTACT_ENC_KEY && await currentChatRole(env.DB,slug,actor)==="platform_owner";
export const businessMailConfigured = (_env:OutboundEnv) => false;
async function ensureSchema(db:D1Database) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS owner_outbound_messages(
    id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, actor_id TEXT NOT NULL,
    channel TEXT NOT NULL, state TEXT NOT NULL, payload_enc TEXT, provider_receipt TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`).run();
}
async function eligibleRecipients(env:OutboundEnv,slug:string,thread?:string) {
  return (await env.DB.prepare(`SELECT m.thread_id,c.id AS channel_id,c.revision,c.external_id AS asset_id,c.credential_enc,m.body_enc,m.event_id
    FROM customer_messages m JOIN customer_channels c ON c.id=m.channel_id AND c.tenant_slug=m.tenant_slug
    WHERE m.tenant_slug=? AND c.provider='messenger' AND c.state='connected' AND c.credential_enc IS NOT NULL
    AND c.revision=m.channel_revision AND m.received_at>unixepoch()-86400
    AND (? IS NULL OR m.thread_id=?)
    AND m.rowid=(SELECT x.rowid FROM customer_messages x WHERE x.tenant_slug=m.tenant_slug AND x.thread_id=m.thread_id
       AND x.channel_revision=c.revision ORDER BY x.received_at DESC,x.rowid DESC LIMIT 1)
    ORDER BY m.received_at DESC LIMIT 50`).bind(slug,thread??null,thread??null).all<RecipientRow>()).results;
}
export async function outboundTargets(env:OutboundEnv,slug:string,actor:ChatActor,query:string) {
  if(!await permitted(env,slug,actor) || !env.CONTACT_ENC_KEY || !enabledChannel(env,"messenger") ||
     !(await tenantSubscriptionAccess(env.DB,slug)).customerMessagingAllowed) throw Error("messenger_unavailable");
  const key={CONTACT_ENC_KEY:env.CONTACT_ENC_KEY};
  const needle=query.trim().toLowerCase();
  if(!needle || needle.length>128) throw Error("recipient_required");
  const matches=[];
  for(const row of await eligibleRecipients(env,slug)) {
    const contact=JSON.parse(await decryptPII(row.body_enc,key)) as {sender?:string;name?:string};
    if(row.thread_id===needle || contact.sender===needle || contact.name?.toLowerCase().includes(needle))
      matches.push({recipient:row.thread_id,label:contact.name || "Messenger contact"});
  }
  return matches.slice(0,10);
}
async function readAction(env:OutboundEnv,slug:string,actor:ChatActor,id:string) {
  return env.DB.prepare("SELECT id,channel,state,payload_enc,provider_receipt,created_at,updated_at FROM owner_outbound_messages WHERE tenant_slug=? AND actor_id=? AND id=?")
    .bind(slug,actor.sender,id).first<OutboundRow>();
}
const safeStatus=(r:OutboundRow)=>({id:r.id,channel:r.channel,state:r.state==="sending"&&r.updated_at<Math.floor(Date.now()/1000)-60?"uncertain":r.state,providerReceipt:r.provider_receipt});
export async function outboundStatus(env:OutboundEnv,slug:string,actor:ChatActor,id:string) {
  if(!await permitted(env,slug,actor))throw Error("forbidden");
  await ensureSchema(env.DB);
  const row=await readAction(env,slug,actor,id);
  return row?safeStatus(row):{state:"not_found"};
}
export async function proposeOutbound(env:OutboundEnv,slug:string,actor:ChatActor,input:OutboundInput) {
  if(!await permitted(env,slug,actor)||!env.CONTACT_ENC_KEY)throw Error("forbidden");
  if(typeof input.text!=="string" || !input.text.trim() || input.text.length>1500)throw Error("invalid_message");
  const key={CONTACT_ENC_KEY:env.CONTACT_ENC_KEY};
  let label:string, revision:string|null=null;
  if(input.channel==="messenger") {
    if(!enabledChannel(env,"messenger") || !(await tenantSubscriptionAccess(env.DB,slug)).customerMessagingAllowed)throw Error("messenger_unavailable");
    const rows=await eligibleRecipients(env,slug,input.recipient);
    if(rows.length!==1)throw Error("recipient_not_eligible");
    const contact=JSON.parse(await decryptPII(rows[0].body_enc,key)) as {name?:string;sender?:string};
    if(!contact.sender || !/^\d{4,25}$/.test(contact.sender))throw Error("recipient_not_eligible");
    label=contact.name||"Messenger contact"; revision=rows[0].revision;
  } else if(input.channel==="email") {
    if(!businessMailConfigured(env))throw Error("mail_not_configured");
    normalizeMessage({to:input.recipient,subject:input.subject,text:input.text});
    label=input.recipient;
  } else throw Error("invalid_channel");
  await ensureSchema(env.DB);
  const payload={...input,label,revision};
  const id=crypto.randomUUID();
  const encrypted=await encryptPII(JSON.stringify(payload),key);
  await env.DB.prepare("INSERT INTO owner_outbound_messages(id,tenant_slug,actor_id,channel,state,payload_enc) VALUES(?,?,?,?,'draft',?)")
    .bind(id,slug,actor.sender,input.channel,encrypted).run();
  return {id,channel:input.channel,recipientLabel:label,subject:input.subject,text:input.text,state:"draft"};
}
export async function confirmOutbound(env:OutboundEnv,slug:string,actor:ChatActor,id:string) {
  if(!await permitted(env,slug,actor)||!env.CONTACT_ENC_KEY)throw Error("forbidden");
  await ensureSchema(env.DB);
  const row=await readAction(env,slug,actor,id);
  if(!row)throw Error("not_found");
  if(row.state!=="draft")return safeStatus(row);
  if(row.created_at<Math.floor(Date.now()/1000)-900 || !row.payload_enc)throw Error("draft_expired");
  const key={CONTACT_ENC_KEY:env.CONTACT_ENC_KEY};
  const p=JSON.parse(await decryptPII(row.payload_enc,key)) as OutboundInput & {revision:string|null};
  let target:RecipientRow|undefined;
  if(p.channel==="messenger") {
    if(!enabledChannel(env,"messenger") || !(await tenantSubscriptionAccess(env.DB,slug)).customerMessagingAllowed)throw Error("messenger_unavailable");
    target=(await eligibleRecipients(env,slug,p.recipient))[0];
    if(!target || target.revision!==p.revision)throw Error("recipient_not_eligible");
  } else if(!businessMailConfigured(env))throw Error("mail_not_configured");
  if(!await permitted(env,slug,actor))throw Error("forbidden");
  const claim=await env.DB.prepare(`UPDATE owner_outbound_messages SET state='sending',updated_at=unixepoch()
    WHERE id=? AND tenant_slug=? AND actor_id=? AND state='draft' AND created_at>unixepoch()-900
    AND EXISTS(SELECT 1 FROM portal_users u JOIN tenants t ON t.slug=u.tenant_slug
      WHERE u.id=? AND u.tenant_slug=? AND u.role='super_admin' AND t.status<>'suspended')`)
    .bind(id,slug,actor.sender,actor.sender,slug).run();
  if(claim.meta.changes!==1) {
    const current=await readAction(env,slug,actor,id);
    if(!current)throw Error("not_found");
    return safeStatus(current);
  }
  let state="uncertain",receipt:string|null=null;
  try {
    if(p.channel==="messenger" && target) {
      const contact=JSON.parse(await decryptPII(target.body_enc,key)) as {sender:string};
      const creds=JSON.parse(await decryptPII(target.credential_enc,key)) as {token:string};
      const sent=await deliverCustomerReply(env,"messenger",{token:creds.token,assetId:target.asset_id,eventId:target.event_id,sender:contact.sender,text:p.text});
      state=sent.state==="accepted"?"accepted":sent.state==="review"?"rejected":"uncertain";receipt=sent.receipt;
    } else if(p.channel==="email") {
      const sent=await unconfiguredMailer.send({to:p.recipient,subject:p.subject??"",text:p.text});
      state=sent.ok?"accepted":sent.code==="network"||sent.code==="provider_rejected"?"uncertain":"rejected";
    }
  } catch { /* No automatic retry after an ambiguous external write. */ }
  await env.DB.prepare("UPDATE owner_outbound_messages SET state=?,provider_receipt=?,payload_enc=NULL,updated_at=unixepoch() WHERE id=? AND tenant_slug=? AND actor_id=? AND state='sending'")
    .bind(state,receipt,id,slug,actor.sender).run();
  return {id,channel:p.channel,state,providerReceipt:receipt};
}
