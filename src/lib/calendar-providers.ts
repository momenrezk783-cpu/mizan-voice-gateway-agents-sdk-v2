// Provider request/response adapters. No network calls or credentials in this module.
export function calendarConfig(b: any, validateWebhook: (url:string)=>string): Record<string,unknown> {
 if(b.provider==='webhook')return {url:validateWebhook(String(b.url))};
 if(b.provider==='calcom' && Number.isSafeInteger(b.event_type_id) && b.event_type_id>0)return {event_type_id:b.event_type_id};
 throw new Error('Invalid calendar configuration');
}
// Resolve Cairo wall time using IANA rules, rejecting ambiguous/nonexistent DST times.
export function cairoStart(date:string,time:string):string {
 if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!/^\d{2}:\d{2}$/.test(time))throw new Error('ISO date and HH:mm required');
 const guess=Date.parse(date+'T'+time+':00Z');if(!Number.isFinite(guess))throw new Error('Invalid date');
 const fmt=new Intl.DateTimeFormat('sv-SE',{timeZone:'Africa/Cairo',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23',numberingSystem:'latn',calendar:'iso8601'});
 const candidates=[2,3].map(offset=>new Date(guess-offset*3600000)).filter(d=>{const parts=Object.fromEntries(fmt.formatToParts(d).map(p=>[p.type,p.value]));return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`===date+' '+time;});
 if(candidates.length!==1)throw new Error('Invalid or ambiguous Cairo time');
 return candidates[0].toISOString();
}
export function calendarRequest(provider:string,cfg:any,secret:string,slots:Record<string,string>,key:string,slug:string,session:string) {
 const start=cairoStart(slots.date,slots.time);
 const headers:Record<string,string>={'Idempotency-Key':key};
 let url:string,body:BodyInit;
 if(provider==='calcom') {
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(slots.email||''))throw new Error('Cal.com booking requires an attendee email');
  url='https://api.cal.com/v2/bookings';headers.Authorization='Bearer '+secret;headers['Content-Type']='application/json';headers['cal-api-version']='2026-02-25';
  body=JSON.stringify({eventTypeId:cfg.event_type_id,start,attendee:{name:slots.name,email:slots.email,phoneNumber:'+20'+slots.phone.slice(1),timeZone:'Africa/Cairo'},metadata:{mizan_session:session}});
 }else {
  url=cfg.url;headers.Authorization='Bearer '+secret;headers['Content-Type']='application/json';body=JSON.stringify({tenant_slug:slug,session_id:session,action:'book_appointment',slots,time_zone:'Africa/Cairo',start});
 }
 return {url,init:{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers,body} as RequestInit};
}
export function confirmedBookingId(provider:string,data:any):string|null {
 let id:unknown;
 if(provider==='calcom' && data.status==='success' && data.data?.status==='accepted')id=data.data.uid;
 if(provider==='webhook' && data.confirmed===true)id=data.booking_id;
 return typeof id==='string' && id.length>0 && id.length<=200?id:null;
}
