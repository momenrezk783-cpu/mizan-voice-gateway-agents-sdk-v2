import {MIZAN_PROFILE as p, resolveMizanContact, type MizanContactEnv} from './mizan-profile';
import {CENTRAL_LEGAL as legal} from './central-legal';
import {renderLandingPage} from './landing-page';
const esc=(s:string)=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const link=(path:string,label:string)=>`<a href="${path}">${label}</a>`;
const quoteSubject=encodeURIComponent('طلب عرض سعر مجاني لخدمات ميزان');
const footer=`<footer><div><b>${p.name}</b><p>ذكاء اصطناعي يتحوّل إلى عمل</p></div><nav aria-label="روابط السياسات">${link('/about','عن ميزان')}${link(legal.privacy,'سياسة الخصوصية')}${link(legal.terms,'شروط الاستخدام والتعاقد')}${link('/#contact','التواصل')}</nav><!--mizan:contact-footer--><p><a href="/#contact">نموذج التواصل</a></p><!--/mizan:contact-footer--><p>العنوان: ${p.city}، ${p.country}</p></footer>`;
function shell(title:string,description:string,path:string,body:string,script='') {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} — Mizan Consult</title><meta name="description" content="${esc(description)}"><link rel="canonical" href="${p.website}${path}"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(description)}"><meta property="og:url" content="${p.website}${path}"><meta property="og:type" content="website"><meta property="og:locale" content="ar_EG"><link rel="icon" href="/brand/mizan-mark.webp" type="image/webp"><link rel="stylesheet" href="/css/site.css">${path === "/" ? '<link rel="stylesheet" href="/css/call-button.css">' : ""}</head><body data-tour-context="landing"><div class="pg"><header class="nav"><a class="brand" href="/" aria-label="Mizan Consult الرئيسية"><span class="brand-mark"><img src="/brand/mizan-mark.webp" alt="" width="32" height="26"></span><span>Mizan Consult<small>حلول ذكاء اصطناعي للأعمال</small></span></a><nav aria-label="التنقل الرئيسي">${link('/#services','الخدمات')}${link('/#packages','الباقات')}${link('/about','عن ميزان')}${link('/call.html','اتصل بميزان')}${link('/workspace','مساحة العمل')}</nav><a id="nav-login-btn" class="btn outline" href="/login">دخول العملاء</a></header><main>${body}</main>${footer}</div>${script}</body></html>\n`;
}
const sections=(items:readonly (readonly [string,string])[])=>items.map(([title,text])=>`<section><h2>${title}</h2><p>${text}</p></section>`).join('');
export function renderPublicPage(path:string):string {
  if(path==='/') return renderLandingPage();
  return shell('عن ميزان','الهوية والخدمات والصفة الحالية لـ Mizan Consult',path,`<article class="legal"><span class="eyebrow">عن النشاط</span><h1>هندسة تقنية، بنتائج عملية.</h1><p class="lead">Mizan Consult، حلول ذكاء اصطناعي للأعمال.</p><section><h2>من نحن؟</h2><p>نتخصص في هندسة الحلول التقنية والذكاء الاصطناعي وتطوير الأنظمة الذكية وأتمتة العمليات المؤسسية. نجمع هندسة البرمجيات والأنظمة الصوتية وتكامل الخدمات وإدارة المعرفة لتحويل الاحتياجات إلى تطبيقات عملية قابلة للتشغيل والتوسع.</p></section><section><h2>رؤيتنا ورسالتنا</h2><p>تطوير حلول ذكاء اصطناعي موثوقة وعملية للمؤسسات العربية، بهندسة تجمع جودة التنفيذ والشفافية وأمن المعلومات وقابلية التكامل مع الأنظمة القائمة.</p></section>${sections(p.services)}<section><h2>التواصل</h2><p>الجهة المقدّمة للخدمة: Mizan Consult. التواصل بالعربية والإنجليزية <!--mizan:contact-about-->عبر <a href="/#contact">نموذج التواصل</a><!--/mizan:contact-about-->. العنوان: ${p.city}، ${p.country}.</p></section><a class="btn" href="/#contact">اطلب عرض سعر مجانًا</a></article>`);
}

export function injectPublicContact(html:string,env?:MizanContactEnv):string {
  const c=resolveMizanContact(env);
  if(!c.email && !c.phone) return html;
  const emailHref=c.email?`mailto:${esc(c.email)}`:'';
  const emailQuoteHref=c.email?`mailto:${esc(c.email)}?subject=${quoteSubject}`:'';
  const asideParts=[
    ...(c.email?[`<p><a class="btn outline" href="${emailQuoteHref}" data-en="Email us">راسلنا بالبريد</a></p>`,`<p><a href="${emailHref}" dir="ltr">${esc(c.email)}</a></p>`]:[]),
    ...(c.phone?[`<p><a dir="ltr" href="tel:${esc(c.phone)}">${esc(c.phoneDisplay)}</a></p>`]:[]),
  ].join('\n            ');
  const footerParts=[
    ...(c.email?[`<a href="${emailHref}" dir="ltr">${esc(c.email)}</a>`]:[]),
    ...(c.phone?[`<a dir="ltr" href="tel:${esc(c.phone)}">${esc(c.phoneDisplay)}</a>`]:[]),
  ].join(' · ');
  const aboutParts=[
    ...(c.email?[`<a href="${emailQuoteHref}">${esc(c.email)}</a>`]:[]),
    ...(c.phone?[`<a dir="ltr" href="tel:${esc(c.phone)}">${esc(c.phoneDisplay)}</a>`]:[]),
  ].join(' أو ');
  return html
    .replace(/<!--mizan:contact-aside-->[\s\S]*?<!--\/mizan:contact-aside-->/u,asideParts)
    .replace(/<!--mizan:contact-footer-->[\s\S]*?<!--\/mizan:contact-footer-->/u,`<p>${footerParts}</p>`)
    .replace(/<!--mizan:contact-about-->[\s\S]*?<!--\/mizan:contact-about-->/u,`عبر ${aboutParts}`);
}
