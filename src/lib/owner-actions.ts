import { currentChatRole, type RuntimeContext } from "./runtime-context";

// Owner-approved external provider exports were removed with the external
// provider integration. Local CRM/Desk work continues through the native
// business-core records; historical action rows can no longer execute.
type Env = { DB: D1Database; CONTACT_ENC_KEY?: string };

export function approvalCommand(body:string) {
  return body.trim().match(/^\/(confirm|cancel) ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
}

export async function resolveOwnerApproval(env:Env,ctx:RuntimeContext,body:string):Promise<string|null> {
  const command=approvalCommand(body);
  if(!command)return null;
  if(!await currentChatRole(env.DB,ctx.slug,ctx))return "الأمر مش متاح للحساب ده.";
  return "الطلب مش موجود في حسابك والمحادثة دي.";
}
