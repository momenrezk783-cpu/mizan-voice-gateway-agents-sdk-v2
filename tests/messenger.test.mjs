import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {registerHooks} from 'node:module';

const asUrl=source=>'data:text/javascript;base64,'+Buffer.from(source).toString('base64');
// messenger.ts now pulls in the channel-chat reply module, whose own imports
// (the AI SDK packages and the persona) must resolve without a live model.
const stubs={
  ai:asUrl("export async function generateText(options){if(globalThis.__mizanGenerate)return globalThis.__mizanGenerate(options);throw new Error('Live AI forbidden in local tests');}"),
  'agents/models/ai-sdk':asUrl('export function createAI(){return id=>({modelId:id});}')
};
registerHooks({resolve(path,context,next){
  if(stubs[path])return {url:stubs[path],shortCircuit:true};
  // Node cannot resolve extensionless TypeScript specifiers; map them for src/lib parents.
  if(/^\.\/[\w-]+$/.test(path)&&context.parentURL?.includes('/src/lib/'))return next(path+'.ts',context);
  return next(path,context);
}});
const {messengerWebhook,messengerInbox,sendMessengerReply}=await import('../src/lib/messenger.ts');
const {encryptPII}=await import('../src/lib/crypto.ts');
const sqlite=new DatabaseSync(':memory:');
sqlite.exec('CREATE TABLE tenants(slug TEXT PRIMARY KEY); INSERT INTO tenants VALUES (\'one\'),(\'two\'); CREATE TABLE company_settings(tenant_slug TEXT,page_id TEXT,token_enc TEXT)');
sqlite.exec(readFileSync(new URL('../migration-messenger.sql',import.meta.url),'utf8'));
const DB={prepare(sql){return {bind(...args){
  const stmt=sqlite.prepare(sql);
  return {first:()=>stmt.get(...args),run:()=>stmt.run(...args),all:()=>({results:stmt.all(...args)})};
}}}};
const env={DB,META_APP_SECRET:'test-secret',META_VERIFY_TOKEN:'test-verify',CONTACT_ENC_KEY:'00'.repeat(32)};
sqlite.prepare('INSERT INTO company_settings VALUES (?,?,?)').run('one','123',await encryptPII('local-test',env));
const url='https://example.test/webhooks/meta/messenger';
const inbound=JSON.stringify({object:'page',entry:[{id:'123',messaging:[{timestamp:Date.now(),recipient:{id:'123'},sender:{id:'99'},message:{mid:'mid1',text:'موعدي إمتى؟'}}]}]});
const signed=()=>new Request(url,{method:'POST',body:inbound,headers:{'x-hub-signature-256':'sha256='+createHmac('sha256',env.META_APP_SECRET).update(inbound).digest('hex')}});
assert.equal((await messengerWebhook(new Request(url,{method:'POST',body:inbound}),env)).status,403);
for(let i=0;i<2;i++) assert.equal((await messengerWebhook(signed(),env)).status,200);
assert.equal((await (await messengerInbox(env,'one')).json()).messages.length,1);
assert.deepEqual((await (await messengerInbox(env,'two')).json()).messages,[]);
const args={page_id:'123',mid:'mid1',text:'هنراجع الحجز'};
const original=globalThis.fetch;
let sends=0;
try {
  globalThis.fetch=async(url,init)=>{
    sends++;
    assert.equal(url,'https://example.test/v1/123/messages');
    assert.deepEqual(JSON.parse(init.body).recipient,{id:'99'});
    return Response.json({message_id:'sent-1'});
  };
  assert.equal((await sendMessengerReply(env,'two','admin',args,'https://example.test/v1')).status,409);
  const replies=await Promise.all([1,2].map(()=>sendMessengerReply(env,'one','admin',args,'https://example.test/v1')));
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  assert.equal(sends,1);
  assert.equal((await (await messengerInbox(env,'one')).json()).messages[0].deliveryId,'sent-1');
} finally { globalThis.fetch=original; sqlite.close(); }
