import { InputError, readJsonBody } from "../request-validation";
import { REGIONS, regionName, validateConfig, saveConnection, providerJson, ZohoError, type ZohoEnv, type ZohoRegion } from "./connection";

export interface ZohoOAuthEnv extends ZohoEnv {
  ZOHO_CRM_OAUTH_CLIENT_ID?: string;
  ZOHO_CRM_OAUTH_CLIENT_SECRET?: string;
  ZOHO_CRM_OAUTH_REGION?: string;
  ZOHO_CRM_OAUTH_REGIONS?: string;
  ZOHO_CRM_OAUTH_REDIRECT_URI?: string;
}

const basePath = "/api/client/integrations/zoho/crm/oauth";
const headers = {"Cache-Control":"no-store","Referrer-Policy":"no-referrer"};
const json = (data: unknown, status = 200) => Response.json(data,{status,headers});
const hash = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest(
  "SHA-256",new TextEncoder().encode(value),
)), n=>n.toString(16).padStart(2,"0")).join("");

function app(env: ZohoOAuthEnv, origin: string, region: ZohoRegion) {
  const redirect = env.ZOHO_CRM_OAUTH_REDIRECT_URI;
  if (redirect !== origin + basePath + "/callback" || !origin.startsWith("https://")) {
    throw new ZohoError("zoho_oauth_app_unavailable",503);
  }

  let clientId = env.ZOHO_CRM_OAUTH_CLIENT_ID;
  let secret = env.ZOHO_CRM_OAUTH_CLIENT_SECRET;
  let authorizationRegion = region;
  if (env.ZOHO_CRM_OAUTH_REGIONS) {
    const regions = JSON.parse(env.ZOHO_CRM_OAUTH_REGIONS);
    const entry = regions && Object.hasOwn(regions,region) ? regions[region] : null;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ZohoError("zoho_oauth_region_unavailable",503);
    }
    clientId = entry.clientId ?? clientId;
    secret = entry.clientSecret ?? secret;
    authorizationRegion = regionName(entry.authorizationRegion ?? (region === "cn" ? "cn" : "us"));
    if ((region === "cn") !== (authorizationRegion === "cn")) {
      throw new ZohoError("zoho_oauth_region_unavailable",503);
    }
  } else if (env.ZOHO_CRM_OAUTH_REGION !== region) {
    throw new ZohoError("zoho_oauth_region_unavailable",503);
  }
  if (typeof clientId !== "string" || !clientId.trim() || typeof secret !== "string" || !secret.trim()) {
    throw new ZohoError("zoho_oauth_app_unavailable",503);
  }
  return {clientId,secret,redirect,region,authorizationOrigin:REGIONS[authorizationRegion].accounts};
}

// Zoho returns cross-site. This page removes the code from the address bar,
// then completes the exchange in a same-origin POST with the existing session.
export function zohoOAuthCallbackPage() {
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>ربط Zoho</title>
    <p role="status">جاري إكمال ربط Zoho…</p><a href="/client">الرجوع لبوابة ميزان</a>
    <script nonce="${nonce}">
    (async () => {
      const params = new URLSearchParams(location.search);
      history.replaceState(null, "", location.pathname);
      const result = document.querySelector("[role=status]");
      if (params.get("error") || !params.get("code") || !params.get("state")) {
        result.textContent = "التفويض ما اكتملش. ارجع للبوابة وابدأ الربط من جديد.";
        return;
      }
      try {
        const response = await fetch("${basePath}/complete", {
          method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({code:params.get("code"),state:params.get("state"),location:params.get("location"),accountsServer:params.get("accounts-server")}),
        });
        if (response.ok) { location.replace("/client?zoho=connected"); return; }
      } catch {}
      result.textContent = "الربط ما اكتملش. افتح البوابة في نفس الحساب وابدأ من جديد.";
    })();
    </script></html>`, {headers:{
    ...headers,"Content-Type":"text/html; charset=utf-8",
    "Content-Security-Policy":`default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
  }});
}

export async function crmOAuth(
  request: Request, env: ZohoOAuthEnv, tenant: string, actor: {id:string;role:string}, fetcher:typeof fetch=fetch,
) {
  const url = new URL(request.url);
  if (!["clinic_admin","super_admin"].includes(actor.role) || !actor.id) return json({error:"Forbidden"},403);
  if (request.method !== "POST" || request.headers.get("Origin") !== url.origin) return json({error:"Forbidden"},403);
  try {
    const body = await readJsonBody(request,4096) as Record<string,unknown>;
    if (url.pathname === basePath + "/start") {
      if (body.share_contact !== true) throw new InputError("Explicit share_contact consent is required");
      const cfg = app(env,url.origin,regionName(body.region));
      const config = validateConfig("crm",body);
      const existing = await env.DB.prepare(
        "SELECT 1 FROM zoho_integrations WHERE tenant_slug=? AND service='crm' AND enabled=1",
      ).bind(tenant).first();
      if (existing) throw new ZohoError("zoho_oauth_already_connected",409);
      const state = crypto.randomUUID()+crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare("DELETE FROM zoho_oauth_states WHERE expires_at<=unixepoch()"),
        env.DB.prepare(`INSERT INTO zoho_oauth_states(state_hash,tenant_slug,actor_id,config_json,expires_at)
          VALUES(?,?,?,?,unixepoch()+600) ON CONFLICT(tenant_slug,actor_id)
          DO UPDATE SET state_hash=excluded.state_hash,config_json=excluded.config_json,expires_at=excluded.expires_at`)
          .bind(await hash(state),tenant,actor.id,JSON.stringify({region:cfg.region,clientId:cfg.clientId,config})),
      ]);
      const provider = new URL("/oauth/v2/auth",cfg.authorizationOrigin);
      provider.search = new URLSearchParams({
        client_id:cfg.clientId,redirect_uri:cfg.redirect,response_type:"code",access_type:"offline",prompt:"consent",state,
        scope:config.module==="Leads" ? "ZohoCRM.modules.leads.ALL" : "ZohoCRM.modules.contacts.ALL",
      }).toString();
      return json({authorization_url:provider.href});
    }
    if (url.pathname !== basePath + "/complete") return json({error:"Not found"},404);
    if (typeof body.state !== "string" || !/^[a-f\d-]{72}$/iu.test(body.state) ||
        typeof body.code !== "string" || !/^[A-Za-z\d._-]{8,1024}$/u.test(body.code)) {
      throw new InputError("Invalid OAuth response");
    }
    const pending = await env.DB.prepare(`DELETE FROM zoho_oauth_states
      WHERE state_hash=? AND tenant_slug=? AND actor_id=? AND expires_at>unixepoch() RETURNING config_json`)
      .bind(await hash(body.state),tenant,actor.id).first<{config_json:string}>();
    if (!pending) throw new ZohoError("zoho_oauth_state_invalid",409);
    const saved = JSON.parse(pending.config_json);
    const cfg = app(env,url.origin,regionName(saved.region));
    const declaredLocation = body.location;
    if (saved.clientId !== cfg.clientId ||
        (declaredLocation != null && (typeof declaredLocation !== "string" || declaredLocation.toLowerCase() !== cfg.region)) ||
        (body.accountsServer != null && body.accountsServer !== REGIONS[cfg.region].accounts)) {
      throw new ZohoError("zoho_oauth_region_mismatch",400);
    }
    const response = await fetcher(REGIONS[cfg.region].accounts+"/oauth/v2/token",{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(8000),
      headers:{"Content-Type":"application/x-www-form-urlencoded"},
      body:new URLSearchParams({
        grant_type:"authorization_code",client_id:cfg.clientId,client_secret:cfg.secret,
        code:body.code,redirect_uri:cfg.redirect,
      }),
    });
    if (!response.ok) throw new ZohoError("zoho_oauth_exchange_failed",502);
    const tokens = await providerJson(response);
    if (tokens.api_domain !== REGIONS[cfg.region].api || typeof tokens.refresh_token !== "string" ||
        typeof tokens.access_token !== "string" || !tokens.access_token) throw new ZohoError("zoho_oauth_exchange_failed",502);
    await saveConnection(env,tenant,"crm",{
      region:cfg.region,config:saved.config,share_contact:true,
      credentials:{client_id:cfg.clientId,client_secret:cfg.secret,refresh_token:tokens.refresh_token},
    },"first-link");
    return json({ok:true});
  } catch (error) {
    if (error instanceof ZohoError || error instanceof InputError) {
      return json({error:error instanceof ZohoError ? error.code : error.message},error.status);
    }
    return json({error:"zoho_oauth_unavailable"},503);
  }
}
