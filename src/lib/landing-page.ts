import { MIZAN_PROFILE as p } from './mizan-profile';
import { CENTRAL_LEGAL as legal } from './central-legal';
import { WORKSPACE_KIND_SOURCES, WORKSPACE_STATUSES } from './workspace-contract';

const esc = (s: string) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

const serviceEn = [
  'Browser-based voice assistants that answer from your workspace knowledge and capture booking and follow-up requests. Telephony and booking confirmation require per-project integration and setup.',
  'Software and AI engineering, coding agents, MCP, multi-agent systems, APIs and automated testing.',
  'Process automation with n8n, connecting applications, databases and cloud services through APIs and webhooks.',
  'Search, knowledge and document tooling for legal and knowledge-heavy work. Not a law practice or legal advice.',
  'Cloudflare Workers architecture, databases, storage, authentication, access controls, data protection, monitoring and operations.'
] as const;

const packageEn = [
  ['Mizan Voice Start', 'For individuals and small teams beginning to receive requests through the browser', ['Browser voice assistant', 'Workspace knowledge setup and inquiry answering', 'Customer request intake and a basic follow-up dashboard']],
  ['Mizan Voice Growth', 'For deeper workflow customization and follow-up', ['Broader conversation-flow customization', 'Booking and follow-up request organization', 'Reporting and integrations per agreement']],
  ['Mizan Voice Private', 'A private deployment prepared to requirements after technical assessment', ['A Mizan interface inside infrastructure you own', 'Permissions and encryption setup', 'Updates and maintenance per agreement; not an instant installation']],
  ['Mizan Coding & AI Engineering', 'Independent technical projects with a defined scope', ['Software, AI agents and MCP development', 'Custom automation and integrations', 'Deliverables, milestones and support defined in the agreement']]
] as const;

const kindMeta = [
  ['message', 'customer_messages', '#2563a8', 'الرسائل', 'Messages'],
  ['task', 'company_tasks', '#6750a4', 'المهام', 'Tasks'],
  ['request', 'client_queries', '#0f766e', 'الطلبات', 'Requests'],
  ['booking', 'booking_operations', '#b96a0b', 'الحجوزات', 'Bookings'],
  ['owner_action', 'owner_business_actions', '#b42318', 'إجراءات المالك', 'Owner actions']
] as const;

const statusAr: Record<string, string> = {
  queued: 'مسجّل وينتظر منفّذًا أو فريق مساحة العمل. لم يُنفَّذ شيء خارجي بعد.',
  running: 'يمسك به منفّذ ويعمل عليه الآن؛ لا نتيجة نهائية مؤكدة بعد.',
  awaiting_approval: 'مطلوب قرار بشري قبل أن يكتمل التنفيذ. لا يُسلَّم شيء قبل هذا القرار.',
  awaiting_delivery: 'مُعدّ أو معتمد محليًا؛ التسليم الخارجي غير مسجّل كمكتمل.',
  succeeded: 'سجّل المصدر نجاحًا نهائيًا ويوجد إيصال موثّق. نوع الإيصال يحدد بالضبط ما تم التحقق منه.',
  failed: 'فشل نهائي بدون نتيجة موثّقة.',
  cancelled: 'سُحب أو رُفض؛ لن يعمل أي شيء بعد الآن.',
  uncertain: 'ربما حدثت محاولة خارجية، أو الحالة المسجّلة غير قابلة للتحقق. لا تعِد عميانًا؛ طابِق أولًا.',
  blocked: 'لا يمكن المتابعة حتى يُصلَح إعداد أو إدخال ناقص.',
  closed: 'أُغلق يدويًا بدون نتيجة خارجية موثّقة.'
};

const statusEn: Record<string, string> = {
  queued: 'Recorded and waiting for a worker or the workspace team. Nothing external has run.',
  running: 'A worker holds it and is doing the work now.',
  awaiting_approval: 'A human decision is required before it can continue.',
  awaiting_delivery: 'Prepared or approved locally; external delivery is not recorded as complete.',
  succeeded: 'The source recorded a terminal success and a verified receipt exists. The receipt kind says exactly what was verified.',
  failed: 'Terminal failure with no verified result.',
  cancelled: 'Withdrawn or rejected; nothing further will run.',
  uncertain: 'An external attempt may have happened, or the recorded state cannot be verified. Reconcile first — never blind-retry.',
  blocked: 'Cannot proceed until configuration or input is fixed.',
  closed: 'Manually closed without a verified external result.'
};

const statusLabelAr: Record<string, string> = {
  queued: 'قيد الانتظار', running: 'جارٍ التنفيذ', awaiting_approval: 'بانتظار الموافقة',
  awaiting_delivery: 'بانتظار التسليم', succeeded: 'ناجح', failed: 'فشل',
  cancelled: 'ملغي', uncertain: 'غير مؤكد', blocked: 'متوقف', closed: 'مغلق'
};
const statusLabelEn: Record<string, string> = {
  queued: 'Queued', running: 'Running', awaiting_approval: 'Awaiting approval',
  awaiting_delivery: 'Awaiting delivery', succeeded: 'Succeeded', failed: 'Failed',
  cancelled: 'Cancelled', uncertain: 'Uncertain', blocked: 'Blocked', closed: 'Closed'
};
const statusFallback = WORKSPACE_STATUSES.map(status => `<article class="status-item">
  <div class="status-item-top"><span class="status-pill st-${status}"><span class="dot"></span><span data-en="${statusLabelEn[status]}">${statusLabelAr[status]}</span></span><code>${status}</code></div>
  <p data-en="${statusEn[status]}">${statusAr[status]}</p>
</article>`).join('');

const sourceStrip = kindMeta.map(([, source, color, ar, en]) =>
  `<span class="strip-src"><i style="background:${color}"></i><code>${source}</code><span data-en="${en}">${ar}</span></span>`
).join('');

const sourceNote = Object.keys(WORKSPACE_KIND_SOURCES).length === 5
  ? 'خمسة مصادر حقيقة في قاعدة البيانات — بلا تخزين مكرر:'
  : 'مصادر الحقيقة في قاعدة البيانات:';

const servicesHtml = p.services.map(([name, text], i) => `<article class="card">
  <h3 dir="auto" data-en="${esc(name)}">${esc(name)}</h3>
  <p data-en="${esc(serviceEn[i] ?? text)}">${esc(text)}</p>
</article>`).join('');

const packagesHtml = p.packages.map(([name, tag, features], i) => {
  const en = packageEn[i];
  return `<article class="card package">
    <span class="eyebrow" data-en="${en ? esc(en[1]) : esc(tag)}">${esc(tag)}</span>
    <h3 data-en="${en ? esc(en[0]) : esc(name)}">${esc(name)}</h3>
    <ul class="clean-list">${features.map((f, fi) => `<li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="${en ? esc(en[2][fi]) : esc(f)}">${esc(f)}</span></li>`).join('')}</ul>
    <a class="btn outline" href="#contact" data-en="Request a free quote">اطلب عرض سعر مجانًا</a>
  </article>`;
}).join('');

const footerLinks = [
  ['#services', 'الخدمات', 'Services'],
  ['#packages', 'الباقات', 'Packages'],
  ['/about', 'عن ميزان', 'About Mizan'],
  ['/', 'الرئيسية', 'Home'],
  [legal.privacy, 'سياسة الخصوصية', 'Privacy policy'],
  [legal.terms, 'شروط الاستخدام والتعاقد', 'Terms of use'],
  ['#contact', 'التواصل', 'Contact']
].map(([href, ar, en]) => `<a href="${href}"${href.startsWith('http') ? ' target="_blank" rel="noopener noreferrer"' : ''} data-en="${en}">${ar}</a>`).join('');

export function renderLandingPage(): string {
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<script>
  if (localStorage.getItem("mizan-workspace-theme") === "dark") {
    document.documentElement.setAttribute("data-theme", "dark");
  }
</script>
<title>ميزان — مساحة عمل شخصية ومهنية | Mizan Consult</title>
<meta name="description" content="ميزان: مساحة عمل شخصية ومهنية للأفراد والأنشطة والفرق، تجمع المحادثات والمهام والطلبات والحجوزات في مكان واحد، مع سجل تنفيذ وإيصالات موثّقة. اطلب عرض سعر مجانًا.">
<link rel="canonical" href="${p.website}/">
<meta property="og:title" content="ميزان — مساحة عمليات تعرف الحقيقة وتثبتها بالإيصال">
<meta property="og:description" content="محادثات خاصة، سجل تنفيذ موحّد، إيصالات موثّقة، وأدلة قابلة للفحص — بحدود معلنة.">
<meta property="og:url" content="${p.website}/">
<meta property="og:type" content="website">
<meta property="og:locale" content="ar_EG">
<link rel="icon" href="/brand/mizan-mark.webp" type="image/webp">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@400;500;600;700&family=DM+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/css/site.css">
<link rel="stylesheet" href="/css/call-button.css">
<link rel="stylesheet" href="/css/landing.css">
</head>
<body class="landing">

  <a class="skip-link" href="#main" data-en="Skip to main content">تخطَّ إلى المحتوى الرئيسي</a>

  <header class="site-header">
    <div class="header-inner">
      <a class="brand-link" href="/" aria-label="Mizan Consult">
        <span class="brand-mark" aria-hidden="true">
          <img src="/brand/mizan-mark.webp" alt="" width="30" height="24">
        </span>
        <span>
          <span class="brand-name"><span data-en="Mizan">ميزان</span> <span dir="ltr">Consult</span></span>
          <span class="brand-sub" data-en="Mizan workspace">مساحة عمل ميزان</span>
        </span>
      </a>

      <nav class="main-nav" aria-label="التنقل الرئيسي" data-en-aria="Main navigation">
        <a href="#call" data-en="Voice call">مكالمة صوتية</a>
        <a href="#what" data-en="What Mizan does">ما يفعله ميزان</a>
        <a href="#who" data-en="Who it is for">لمن صُمّم</a>
        <a href="#trust" data-en="Truth &amp; receipts">الثقة والإيصالات</a>
        <a href="#statuses" data-en="Statuses">الحالات العشر</a>
        <a href="#services" data-en="Services">الخدمات</a>
        <a href="#packages" data-en="Packages">الباقات</a>
      </nav>

      <div class="header-actions">
        <a class="btn btn-sm btn-ghost btn-ws-hdr" id="headerCallBtn" href="/call/mizan-hq" aria-label="اتصل بميزان" data-en-aria="Call Mizan">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.9a2 2 0 0 1-.5 2.1L8 10a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.9.7a2 2 0 0 1 1.7 2z"/></svg>
          <span data-en="Call Mizan">اتصل بميزان</span>
        </a>
        <button class="btn btn-sm btn-ghost" id="langToggle" type="button" aria-label="Switch language">EN</button>
        <button class="icon-btn" id="themeToggle" type="button" aria-label="تبديل المظهر" data-en-aria="Toggle theme">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4"/><circle cx="12" cy="12" r="4"/></svg>
        </button>
        <a class="btn btn-primary btn-sm" id="nav-login-btn" href="/login">
          <span data-en="Open workspace">افتح مساحة العمل</span>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="dir-arrow"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
        </a>
      </div>
    </div>
  </header>

  <main id="main">
    <div class="hero-wrap" id="top">
      <div class="container hero">
        <div>
          <span class="eyebrow"><span class="eyebrow-dot"></span><span data-en="Personal &amp; professional workspace · Arabic-first">مساحة عمل شخصية ومهنية · عربية أولًا وبالـ RTL</span></span>
          <h1>
            <span data-en="Know what actually happened.">اعرف ما حدث فعلًا.</span><br>
            <span class="accent" data-en="And know your next move.">واعرف خطوتك القادمة.</span>
          </h1>
          <p class="hero-sub" data-en="Mizan brings messages, delegated tasks, requests, bookings and owner-approved actions into one calm workspace — where nothing is called «succeeded» without a verified receipt, and uncertain outcomes are reconciled rather than blindly retried.">ميزان يجمع رسائل العملاء والمهام المفوّضة والطلبات والحجوزات وإجراءات المالك المعتمدة في مساحة عمل هادئة واحدة — لا تُسمّي أي نتيجة «ناجحة» دون إيصال موثّق، ولا تعيد المحاولة عميانًا عندما تكون النتيجة غير مؤكدة.</p>
          <div class="hero-ctas">
            <a class="btn btn-primary btn-lg" href="/login">
              <span data-en="Enter the operator workspace">ادخل مساحة العمل اليومية</span>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="dir-arrow"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
            </a>
            <a id="home-voice-demo" class="voice-call-button" href="/c/mizan-hq">
              <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 3a4 4 0 0 0-4 4v4a4 4 0 0 0 8 0V7a4 4 0 0 0-4-4zM5 11a7 7 0 0 0 14 0M12 18v3"/></svg>
              <span data-en="Try a voice call">جرّب مكالمة صوتية</span>
            </a>
            <a class="btn btn-lg" href="#trust">
              <span data-en="See how receipts prove truth">شاهد كيف نثبت الحقيقة</span>
            </a>
            <a class="btn" href="/signup" data-subscribe hidden data-en="Subscribe">اشترك</a>
          </div>
          <div class="hero-notes">
            <span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="workspace scope from signed session only">نطاق مساحة العمل من الجلسة الموقّعة فقط</span></span>
            <span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="No message bodies or contact PII in ledger">لا نصوص رسائل ولا بيانات تواصل في السجل</span></span>
            <span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="External writes need explicit approval">أي كتابة خارجية تحتاج موافقة صريحة</span></span>
          </div>
        </div>

        <div class="truth-card-shell">
          <div class="truth-card" aria-label="مثال توضيحي على إسقاط الحالة والإيصال">
            <div class="truth-head">
              <div class="truth-title">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>
                <span data-en="Illustrative demo · sample rows, same native state, different truth">عرض توضيحي · صفوف عيّنة، نفس الحالة الأصلية بمعانٍ مختلفة</span>
              </div>
              <span class="native-chip">mizan.workspace.v1</span>
            </div>
            <div class="truth-tabs" role="tablist" aria-label="Sample executions" data-en-aria="Sample executions" id="truthTabs"></div>
            <div class="truth-body" id="truthBody" aria-live="polite"></div>
            <p class="demo-note" data-en="Sample data for explanation only — not your workspace records.">بيانات تجريبية للتوضيح فقط — ليست سجلات مساحة عملك.</p>
          </div>
        </div>
      </div>
    </div>

    <div class="source-strip">
      <div class="container strip-inner">
        <span class="strip-label" data-en="Five authoritative D1 sources — no duplicate storage:">${sourceNote}</span>
        <div class="strip-sources">${sourceStrip}</div>
      </div>
    </div>


    <section class="section section-alt" id="call">
      <div class="container">
        <div class="sec-head">
          <span class="sec-kicker" data-en="CUSTOMER VOICE ACCESS · /c/:tenant">وصول الزوار إلى ميزان · مكالمات صوتية مباشرة</span>
          <h2 data-en="One tap from your site visitor to Mizan's voice.">بضغطة واحدة من زائر موقعك إلى صوت ميزان.</h2>
          <p data-en="Visitors don't need accounts or the operator workspace. Each workspace gets a public call page on /c/:slug, a floating website call button from /widget/:slug.js, and a QR code with share links. Signed-in staff can fetch the active link from GET /api/client/share-links.">الزائر لا يحتاج حسابًا ولا يدخل مساحة العمل الخاصة. لكل مساحة عمل صفحة مكالمة صوتية عامة على /c/:slug، وزر اتصال عائم عبر /widget/:slug.js، ورمز QR مع روابط مشاركة. الموظف المسجّل الدخول يقدر يجيب الرابط النشط من GET /api/client/share-links.</p>
        </div>

        <div class="active-link-bar">
          <div class="alb-left">
            <span class="src-badge sample" id="landSourceBadge">صفحة مساحة العمل</span>
            <div class="alb-code"><code id="landActiveUrl" dir="ltr">/c/mizan-hq</code></div>
          </div>
          <div class="alb-actions">
            <a class="btn btn-sm" id="landLobbyBtn" href="/call/mizan-hq" data-en="Open visitor call page">افتح صفحة اتصال الزوار</a>
            <button class="btn btn-sm" id="landFetchLiveBtn" type="button" data-en="Fetch live share links">جلب رابط مساحة العمل الحقيقي</button>
          </div>
        </div>

        <div class="grid-3">
          <article class="card">
            <div class="card-icon" style="background:var(--brand-soft);color:var(--brand)">
              <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M8 8h8v8H8z"/></svg>
            </div>
            <h3 data-en="Floating call button (widget)">الزر العائم على موقعك (الودجت)</h3>
            <p data-en="Paste the embed_code before &lt;/body&gt; on any site. Visitors tap the bubble on any page to open the voice call without leaving your site.">ضع كود embed_code قبل وسم &lt;/body&gt; في موقعك. الزائر يضغط الفقاعة من أي صفحة ليفتح المكالمة الصوتية من غير ما يسيب موقعك.</p>

            <div class="embed-stage" aria-hidden="true">
              <div class="embed-browser-bar"><i></i><i></i><i></i></div>
              <div class="embed-stage-lines"><span></span><span></span><span></span></div>
              <span class="stage-mini-bubble" id="stageBubble" data-side="right">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.9a2 2 0 0 1-.5 2.1L6 10a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.9.7a2 2 0 0 1 1.7 2z"/></svg>
                ميزان
              </span>
            </div>
            <div class="pos-chips" role="group" aria-label="Widget corner position" data-en-aria="Widget corner position">
              <button class="chip-filter" type="button" data-widget-pos="left" aria-pressed="false" data-en="Corner: left">الزاوية اليسرى</button>
              <button class="chip-filter" type="button" data-widget-pos="right" aria-pressed="true" data-en="Corner: right">الزاوية اليمنى</button>
            </div>

            <div class="code-snippet" id="embedSnippet"></div>
            <div style="font-size:11px;color:var(--muted)"><code id="embedCodeTag" style="font-size:10.5px" dir="ltr">/widget/mizan-hq.js</code> · <span data-en="Generated from your active workspace link">يُبنى من رابط مساحة عملك النشط</span></div>
            <div class="embed-actions">
              <button class="btn btn-sm" id="copyEmbedBtn" type="button" data-en="Copy embed code">نسخ كود التضمين</button>
              <button class="btn btn-sm btn-primary" id="openLiveWidgetBtn" type="button" data-en="Try live widget on this page">جرّب الودجت الحي الآن</button>
            </div>
          </article>

          <article class="card">
            <div class="card-icon" style="background:var(--blue-bg);color:var(--blue)">
              <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>
            </div>
            <h3 data-en="Direct voice link (call_url)">رابط الاتصال المباشر (call_url)</h3>
            <p data-en="A public URL on /c/:tenant that opens the existing voice runtime directly — put it in your bio, ads, WhatsApp, or SMS campaigns.">رابط عام على المسار /c/:tenant يفتح مشغّل الصوت الحالي لميزان مباشرة — ضعه في البايو أو الإعلانات أو واتساب أو رسائل الحملات.</p>
            <div style="margin-block:14px;padding:14px;background:var(--surface-soft);border:1px solid var(--border);border-radius:12px;text-align:center">
              <div style="font-size:11.5px;color:var(--muted);margin-block-end:8px" data-en="Customer-facing button preview">معاينة الزر كما يراه عميلك</div>
              <a class="btn btn-primary" data-widget-call href="/c/mizan-hq" style="width:100%;min-height:46px">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.9a2 2 0 0 1-.5 2.1L6 10a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.9.7a2 2 0 0 1 1.7 2z"/></svg>
                <span data-en="Talk to our voice assistant">كلّم مساعدنا الصوتي</span>
              </a>
            </div>
            <div class="code-snippet" style="text-align:center" id="landCallSlug" dir="ltr">/c/mizan-hq</div>
            <div class="embed-actions">
              <button class="btn btn-sm" id="copyCallUrlBtn" type="button" data-en="Copy call link">نسخ الرابط</button>
              <a class="btn btn-sm" id="landCallLobbyBtn" href="/call/mizan-hq" data-en="Pre-call lobby & mic check">صفحة التهيئة وفحص المايك</a>
            </div>
          </article>

          <article class="card">
            <div class="card-icon" style="background:var(--green-bg);color:var(--green)">
              <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM18 18h3v3h-3z"/></svg>
            </div>
            <h3 data-en="QR code & social sharing">رمز QR ومشاركة المنصات</h3>
            <p data-en="Print the QR in branches, receipts, or packaging — customers scan and call. Share the link on WhatsApp, Telegram, and other channels.">اطبع رمز QR في الفروع أو الفواتير أو العبوات — العميل يمسح ويتصل فورًا. وشارك الرابط على واتساب وتيليجرام والقنوات الأخرى.</p>
            <div class="land-qr-row">
              <div class="land-qr-box" id="landQrBox"></div>
              <div style="flex:1 1 130px;min-width:0">
                <p style="font-size:12px;color:var(--muted);margin:0" data-en="Scannable QR for the active link — scan with any phone camera.">رمز QR حقيقي للرابط النشط — امسحه بأي كاميرا هاتف.</p>
              </div>
            </div>
            <div class="social-row" id="landSocialRow" style="display:flex;flex-wrap:wrap;gap:7px"></div>
            <p style="margin-block-start:12px;font-size:12px;color:var(--muted)" data-en="Phone-line routing through Mizan Android gateway devices is managed separately in Portal → Voice devices.">توجيه خط الهاتف الأرضي عبر أجهزة بوابة ميزان (أندرويد) يُدار بشكل مستقل من البوابة ← أجهزة بوابة ميزان.</p>
          </article>
        </div>

        <div class="owner-link-box">
          <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:10px;align-items:center">
            <div>
              <strong style="font-size:14px" data-en="Have a workspace on Mizan? Preview your real link">عندك مساحة عمل على ميزان؟ جرّب رابطك الحقيقي هنا</strong>
              <p style="margin:3px 0 0;font-size:12.5px;color:var(--muted)" data-en="Fetch it from your signed-in Portal session, or paste a call link (/c/slug) or workspace slug from Portal → Share links. Previewed only in this browser.">اجلبه من جلسة دخولك في البوابة، أو الصق رابط اتصال (/c/slug) أو معرّف مساحة العمل من البوابة ← روابط ومشاركة. يُعرض في هذا المتصفح فقط.</p>
            </div>
            <a class="btn btn-sm" href="/client" data-en="Portal → Links & QR">البوابة ← روابط ومشاركة</a>
          </div>
          <div class="owner-link-form">
            <input id="landUrlInput" type="text" dir="ltr" placeholder="https://www.mizanconsult.com/c/mizan-hq  أو  mizan-hq" aria-label="call_url or workspace slug">
            <div class="owner-link-btns">
              <button class="btn btn-primary btn-sm" id="landSaveUrlBtn" type="button" data-en="Apply link to previews">تطبيق الرابط على المعاينات</button>
              <button class="btn btn-sm" id="landResetUrlBtn" type="button" data-en="Reset to default">رجوع للافتراضي</button>
            </div>
          </div>
          <div class="lmsg" id="landLinkMsg" role="status" aria-live="polite"></div>
        </div>
      </div>
    </section>

    <section class="section" id="what">
      <div class="container">
        <div class="sec-head">
          <span class="sec-kicker" data-en="WHAT MIZAN DOES">ما الذي يفعله ميزان؟</span>
          <h2 data-en="One Mizan identity. Real execution. Evidence you can inspect.">هوية ميزان واحدة. تنفيذ حقيقي. ودليل يمكنك فحصه بنفسك.</h2>
          <p data-en="Mizan is not a second bot runtime and does not invent progress. It works on your existing authorized tools, conversations and D1 tables — and projects what happened with exact semantics.">ميزان ليس محرك وكلاء ثانيًا ولا يختلق خطوات تقدّم. يعمل بنفس الأدوات والصلاحيات والجداول المعتمدة لديك، ويعرض ما حدث بدلالات دقيقة لا تقبل اللبس.</p>
        </div>

        <div class="grid-3">
          <article class="card">
            <div class="card-icon" style="background:var(--brand-soft);color:var(--brand)">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 10h8M8 13h5"/></svg>
            </div>
            <h3 data-en="Private conversation with Mizan">محادثة خاصة مع ميزان</h3>
            <p data-en="Persistent owner-private conversations in Egyptian Arabic by default with full English. Live updates tail stored run events over SSE — reconnect resumes from Last-Event-ID without re-executing a single step.">محادثات خاصة بصاحبها داخل مساحة العمل، بالعربية المصرية افتراضيًا وبدعم كامل للإنجليزية. التحديث الحيّ يقرأ من الأحداث المحفوظة عبر SSE، وإعادة الاتصال تستأنف من آخر تسلسل دون إعادة تنفيذ أي خطوة.</p>
            <ul class="clean-list">
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="Idempotent send via client_message_id — retry never duplicates a message">إرسال غير مكرر عبر معرّف العميل — إعادة المحاولة لا تكرر الرسالة</span></li>
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="Cooperative cancel keeps partial text with an explicit cancelled state">إيقاف تعاوني يحتفظ بالنص الجزئي مع حالة «ملغى» واضحة</span></li>
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="Task proposals confirmed by event sequence; other proposals honestly routed to Portal">تأكيد المهام المقترحة برقم الحدث المحفوظ؛ والاقتراحات الأخرى تُحال بوضوح إلى البوابة</span></li>
            </ul>
          </article>

          <article class="card">
            <div class="card-icon" style="background:var(--violet-bg);color:var(--violet)">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h16M4 18h10"/><circle cx="19" cy="18" r="3"/></svg>
            </div>
            <h3 data-en="Unified execution ledger">سجل التنفيذ الموحّد</h3>
            <p data-en="One stable identity (&amp;lt;kind&amp;gt;:&amp;lt;source id&amp;gt;) across five D1 sources, ten documented statuses, and keyset pagination that never drifts when rows change.">هوية ثابتة واحدة بصيغة <code>&lt;kind&gt;:&lt;source id&gt;</code> عبر خمسة مصادر وعشر حالات موثقة، مع ترقيم صفحات بمؤشر ثابت لا ينحرف عند تغيّر السجلات.</p>
            <ul class="clean-list">
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="native_status untouched beside documented status">الحالة الأصلية كما هي في المصدر بجوار الحالة المُسقطة</span></li>
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="Always-visible «needs you / stuck / uncertain» queues">طوابير دائمة الظهور: «يحتاجك / متوقف / غير مؤكد»</span></li>
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="Keyset cursor (updated_at, id) with page limits 10–50 items">ترقيم مفتاحي بالحدود المسموحة ١٠–٥٠ عنصرًا في الصفحة</span></li>
            </ul>
          </article>

          <article class="card">
            <div class="card-icon" style="background:var(--blue-bg);color:var(--blue)">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="10" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4M12 15v3"/></svg>
            </div>
            <h3 data-en="Glass Box evidence &amp; artifacts">أدلة الصندوق الزجاجي والمخرجات</h3>
            <p data-en="Tool, task, queue and subagent events join your execution by execution.id. Sanitized envelopes show recovery semantics — never private reasoning, prompts, arguments or contact PII.">أحداث الأدوات والمهام والطوابير والوكلاء الفرعيين ترتبط بالتنفيذ عبر المعرّف نفسه. مغلّفات مُنقّحة تعرض معنى الاسترداد — دون كشف استنتاجات النموذج أو التعليمات أو الوسائط أو بيانات العملاء.</p>
            <ul class="clean-list">
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="manual_review stops blind retries after external side effects">مراجعة يدوية تمنع إعادة المحاولة عند احتمال حدوث أثر خارجي</span></li>
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="Artifact cards and previews render only inside empty-sandbox iframes">بطاقات ومعاينات المخرجات داخل إطارات معزولة بلا صلاحيات نهائيًا</span></li>
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="Scoped memory with owner/workspace/customer/task boundaries">ذاكرة بنطاقات واضحة وحدود خصوصية لا تتجاوز المالك أو مساحة العمل</span></li>
            </ul>
          </article>
        </div>
      </div>
    </section>

    <section class="section section-alt" id="who">
      <div class="container">
        <div class="sec-head">
          <span class="sec-kicker" data-en="WHO IT IS FOR">لمن صُمّمت مساحة العمل؟</span>
          <h2 data-en="Built for the people accountable for the outcome.">صُمّمت للأشخاص المسؤولين عن النتيجة — لا لمجرد مشاهدة الرسوم.</h2>
          <p data-en="Roles, membership and workspace status are re-checked in D1 on every request. Missing permission is displayed as a clear gate, never as a fake button.">الأدوار والعضوية وحالة مساحة العمل تُعاد مراجعتها في قاعدة البيانات مع كل طلب. وغياب الصلاحية يظهر كحدّ واضح مكتوب — لا كزرّ صامت لا يعمل.</p>
        </div>

        <div class="grid-3">
          <article class="card persona-card">
            <h3 data-en="Workspace administrators &amp; operations leads">مسؤولو مساحة العمل وقادة التشغيل</h3>
            <p data-en="Start your day from what actually needs a human: drafts awaiting review, blocked tasks, and external attempts with unknown outcomes.">ابدأ يومك مما يحتاج قرارًا بشريًا فعلًا: مسودات بانتظار المراجعة، مهام متوقفة بسبب عائق، ومحاولات خارجية نتيجتها غير معروفة.</p>
            <ul class="clean-list">
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="Full mizan.workspace.v1 and Glass Box read access">وصول كامل لعقد التنفيذ وقراءة أدلة الصندوق الزجاجي</span></li>
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="Review task approvals in Team Operations">مراجعة اعتمادات المهام من صفحة تشغيل الفريق</span></li>
            </ul>
            <span class="persona-role">clinic_admin · super_admin</span>
          </article>

          <article class="card persona-card" style="border-block-start-color: var(--blue)">
            <h3 data-en="Owners &amp; platform owners">الملّاك والمالك العام للمنصة</h3>
            <p data-en="Explicit approval before any external business write to CRM or Desk. Provider receipts prove the provider record — never customer response.">الموافقة الصريحة شرط أساسي قبل أي كتابة خارجية في نظام إدارة العملاء أو الدعم. إيصال المزوّد يثبت سجل المزوّد — وليس استجابة العميل.</p>
            <ul class="clean-list">
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="Approval expiry is explicit; expired approvals never execute">انتهاء صلاحية الموافقة واضح؛ والموافقة المنتهية لا تُنفَّذ</span></li>
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="Private owner memory never leaks into workspace prompts">ذاكرة المالك الخاصة لا تدخل في سياق مساحة العمل أبدًا</span></li>
            </ul>
            <span class="persona-role">owner_business_actions · owner memory</span>
          </article>

          <article class="card persona-card" style="border-block-start-color: var(--violet)">
            <h3 data-en="Reception &amp; workspace team members">فريق الاستقبال وأعضاء مساحة العمل</h3>
            <p data-en="Each member's workspace conversations are private to them. Teams follow up local requests with truthful states and know when an answer is local-only.">محادثات كل عضو في مساحة العمل خاصة به وحده. يتابع الفريق طلبات العملاء المحلية بحالات صادقة، ويعرف متى تكون الإجابة مسجلة محليًا دون دليل تسليم خارجي.</p>
            <ul class="clean-list">
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="Conversation and run APIs strictly scoped to conversation owner">واجهات المحادثات والتشغيل مقصورة تمامًا على صاحبها</span></li>
              <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg><span data-en="Employee role limits (e.g., knowledge write 403) shown honestly">قيود دور الموظف تظهر بوضوح عند عدم تفعيل الصلاحية</span></li>
            </ul>
            <span class="persona-role">private conversations · scoped memory</span>
          </article>
        </div>
      </div>
    </section>

    <section class="section" id="trust">
      <div class="container">
        <div class="sec-head">
          <span class="sec-kicker" data-en="TRUST BY DESIGN">الثقة بالتصميم · سبعة مبادئ لا تتغير</span>
          <h2 data-en="Receipts prove exactly what they say — and nothing more.">الإيصالات تثبت ما تقوله حرفيًا — ولا تثبت ما لا تقوله.</h2>
          <p data-en="These seven invariants come straight from the mizan.workspace.v1 contract descriptor and the Workspace UI system. Select any principle to see a real example.">هذه المبادئ السبعة مأخوذة مباشرة من واصف عقد البيانات ونظام الواجهة في ميزان. اختر أي مبدأ لترى مثالًا عمليًا من بيانات المصدر.</p>
        </div>

        <div class="invariant-tabs" role="tablist" aria-label="Contract invariants" data-en-aria="Contract invariants" id="invTabs"></div>
        <div class="inv-panel" id="invPanel"></div>

        <div style="margin-block-start:22px;display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between">
          <span style="font-size:13px;color:var(--muted)" data-en="Five verified receipt kinds: provider_receipt · delivery_receipt · calendar_confirmation · crm_export · desk_export">خمسة أنواع إيصالات موثّقة فقط — لا نخترع غيرها ولا نستنتجها من الموافقة.</span>
          <button class="btn" id="receiptGuideBtn" type="button">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/></svg>
            <span data-en="Receipt kinds &amp; what they prove">دليل أنواع الإيصالات ومعانيها</span>
          </button>
        </div>
      </div>
    </section>

    <section class="section section-alt" id="statuses">
      <div class="container">
        <div class="sec-head">
          <span class="sec-kicker" data-en="10 DOCUMENTED PROJECTION STATUSES">الحالات العشر للإسقاط</span>
          <h2 data-en="status is a documented projection. native_status never changes.">الحالة المعروضة إسقاط موثّق، والحالة الأصلية لا تُمسّ.</h2>
          <p data-en="Every status in mizan.workspace.v1 has one fixed meaning across all five sources. «closed» is a local closure — not external delivery. «uncertain» means reconcile, not retry.">لكل حالة معنى ثابت واحد عبر المصادر الخمسة. «مغلق» يعني إغلاقًا محليًا وليس تسليمًا خارجيًا. و«غير مؤكد» يعني طابِق أولًا — لا تعِد الإرسال.</p>
        </div>

        <div class="status-filter-row">
          <input class="search-input" id="statusSearch" type="search" placeholder="ابحث في الحالات (succeeded, review, حجز…)" aria-label="بحث في الحالات" data-en-aria="Search statuses" dir="auto">
          <button class="chip-filter" type="button" data-sgroup="all" aria-pressed="true" data-en="All">الكل</button>
          <button class="chip-filter" type="button" data-sgroup="attention" aria-pressed="false" data-en="Needs attention">تحتاج انتباهك</button>
          <button class="chip-filter" type="button" data-sgroup="active" aria-pressed="false" data-en="In motion">قيد الحركة</button>
          <button class="chip-filter" type="button" data-sgroup="terminal" aria-pressed="false" data-en="Terminal / local">نهائي أو محلي</button>
        </div>
        <div class="status-grid" id="statusGrid">${statusFallback}</div>
        <noscript><p style="margin-block-start:14px;color:var(--muted)">فعّل JavaScript للبحث والتصفية التفاعلية. القائمة أعلاه تعرض الحالات العشر الثابتة.</p></noscript>
      </div>
    </section>

    <section class="section" id="limits">
      <div class="container">
        <div class="sec-head">
          <span class="sec-kicker" data-en="EXPLICIT LIMITATIONS">حدود معلنة من اليوم الأول</span>
          <h2 data-en="What the workspace does not do — stated plainly, not hidden.">ما لا تفعله مساحة العمل اليوم — نقوله صراحةً بدل إخفائه.</h2>
          <p data-en="A capability that is not supported is rendered as an honest limitation or an explicit link to the Portal — never as a dead button or simulated success.">القدرة غير المدعومة تُعرض كقيد صريح أو رابط واضح إلى البوابة — وليس كزرّ معطّل بلا سبب أو نجاح مُختلق.</p>
        </div>

        <div class="grid-3">
          <article class="card limit-card">
            <h3><code>search</code> <span data-en="Text search only">بحث نصي فقط</span></h3>
            <p data-en="Workspace search is text-mode (2–120 characters) with debounce and stale-response protection. Semantic search is never claimed, and call details remain in the Portal call log.">بحث مساحة العمل نصي (٢–١٢٠ حرفًا) مع مهلة قصيرة وحماية من النتائج المتأخرة. لا ندّعي بحثًا دلاليًا، وتفاصيل المكالمات الكاملة تبقى في سجل المكالمات بالبوابة.</p>
          </article>
          <article class="card limit-card">
            <h3><code>agents</code> <span data-en="Shared runtime identity">تشغيل مشترك للوكلاء</span></h3>
            <p data-en="Catalog agent profiles run on the same Mizan runtime and identity. Profile selection is stored conversation metadata; unavailable profiles are disabled with their real discovery reason.">ملفات الوكلاء في الفهرس تعمل على نفس محرك وهوية ميزان. اختيار الملف بيانات وصفية محفوظة للمحادثة، والملفات غير المتاحة تظهر معطّلة مع سببها الفعلي.</p>
          </article>
          <article class="card limit-card">
            <h3><code>approvals</code> <span data-en="Where confirmation happens">أماكن الاعتماد الصحيحة</span></h3>
            <p data-en="Only task.proposed with start or retry can be confirmed from Workspace (via stored event_seq and required permissions). Outbound, Messenger and general approval proposals, and ledger rows, are confirmed from the Portal or Team Operations.">تأكيد المهام المقترحة من مساحة العمل يقتصر على البدء أو إعادة المحاولة عبر رقم الحدث المحفوظ وبالصلاحيات المطلوبة. اقتراحات الإرسال الخارجي وMessenger وطلبات الموافقة العامة وسجلات الحجوزات تُراجع من البوابة أو صفحة تشغيل الفريق.</p>
          </article>
          <article class="card limit-card">
            <h3><code>email delivery</code> <span data-en="Provider acceptance ≠ recipient delivery">قبول البريد ≠ وصوله</span></h3>
            <p data-en="Email delivery is offered only when an artifact reference declares support. Results report mail-transport acceptance; delivery_confirmed stays false unless the transport proves otherwise.">إرسال المخرجات بالبريد يظهر فقط عندما يعلن مرجع الملف دعمه. النتيجة تعبّر عن قبول خادم البريد، وتظل حالة التسليم للمستلم غير مؤكدة ما لم يثبت الناقل ذلك.</p>
          </article>
          <article class="card limit-card">
            <h3><code>knowledge &amp; files</code> <span data-en="No delete or upload in UI">لا حذف أو رفع من الواجهة</span></h3>
            <p data-en="Knowledge entries can be listed, added and edited — deletion and document upload are not supported in the Workspace UI. Artifact files originate from executed tasks and messages, not manual upload.">بنود المعرفة تُعرض وتُضاف وتُعدّل فقط؛ الحذف ورفع المستندات غير مدعومين في هذه الواجهة. وملفات المخرجات تأتي من المهام والرسائل المنفّذة لا من رفع يدوي.</p>
          </article>
          <article class="card limit-card">
            <h3><code>memory</code> <span data-en="Scope discipline">انضباط نطاقات الذاكرة</span></h3>
            <p data-en="Customer-scope memory exists in storage but is not auto-injected into conversations because conversations have no customer subject link yet. Global sharing is an owner-only action storing new sanitized text.">ذاكرة نطاق العميل موجودة في التخزين لكنها لا تُحقن تلقائيًا في المحادثات لعدم ربط المحادثة بموضوع عميل محدد بعد. والمشاركة للنطاق العام إجراء خاص بالمالك بنص جديد منقّح فقط.</p>
          </article>
        </div>
      </div>
    </section>

    <section id="architecture" class="section section-alt mizan-architecture" aria-labelledby="architecture-title">
      <div class="container">
        <div class="arch-intro">
          <div>
            <span class="sec-kicker" data-en="MIZAN ARCHITECTURE">معمارية ميزان</span>
            <h2 id="architecture-title" data-en="Intelligence understands. Tools execute. Outcomes you can review.">ذكاء يفهم. أدوات تنفّذ. نتائج تقدر تراجعها.</h2>
            <p data-en="Mizan combines customer communication, knowledge and business tools in one architecture, with workspace data separation and documented execution.">ميزان يجمع التواصل مع العملاء والمعرفة وأدوات العمل في معمارية واحدة، مع فصل بيانات مساحات العمل وتوثيق ما تم تنفيذه.</p>
          </div>
          <div class="arch-brand">
            <img src="/brand/mizan-mark.webp" alt="" width="52" height="42">
            <strong dir="ltr">Mizan Consult</strong>
          </div>
        </div>
        <div class="arch-map">
          <div class="arch-inputs" aria-label="قنوات التواصل" data-en-aria="Communication channels">
            <span data-en="Voice calls">المكالمات الصوتية</span>
            <span data-en="Connected messaging channels">قنوات الرسائل المتصلة</span>
            <span data-en="Workspace owner">صاحب مساحة العمل</span>
          </div>
          <div class="arch-connector" aria-hidden="true"></div>
          <article class="arch-core">
            <div class="arch-core-heading">
              <span class="arch-kicker">CORE INTELLIGENCE</span>
              <h3 dir="ltr">Mizan Core</h3>
              <p data-en="The intelligent core of your Mizan assistant">النواة الذكية لمساعد ميزان</p>
            </div>
            <div class="arch-capabilities">
              <span data-en="Knowledge &amp; memory">المعرفة والذاكرة</span>
              <span data-en="Request understanding">فهم الطلب</span>
              <span data-en="Skills &amp; actions">المهارات والإجراءات</span>
              <span data-en="Follow-up">المتابعة</span>
            </div>
          </article>
          <div class="arch-connector" aria-hidden="true"></div>
          <div class="arch-tools">
            <article>
              <span class="arch-kicker">BUSINESS TOOLS</span>
              <h3 data-en="Execution tools managed by Mizan">أدوات تنفيذ يديرها ميزان</h3>
              <p dir="ltr">Zoho CRM · Desk · Bookings · Billing · Mail</p>
              <small data-en="Integration depends on permissions and setup; the customer deals with Mizan.">تتكامل حسب الصلاحيات والإعداد؛ العميل يتعامل مع ميزان.</small>
            </article>
            <article>
              <span class="arch-kicker">INFRASTRUCTURE</span>
              <h3 data-en="Operations and monitoring infrastructure">بنية تشغيل ومراقبة</h3>
              <p dir="ltr">Cloudflare Workers · Durable Objects · D1 · Langfuse</p>
              <small data-en="Sessions, knowledge, operation logs and workspace-level isolation.">جلسات ومعرفة وسجلات تشغيل وعزل على مستوى مساحة العمل.</small>
            </article>
          </div>
          <div class="arch-connector" aria-hidden="true"></div>
          <article class="arch-evidence">
            <div>
              <span class="arch-kicker">ACCOUNTABILITY</span>
              <h3 dir="ltr">Mizan Glass Box</h3>
              <p data-en="Review conversations, actions and their proven results from your workspace.">راجع المحادثات والإجراءات ونتائجها المثبتة من مساحة عملك.</p>
            </div>
            <div class="arch-evidence-tags">
              <span data-en="Records">السجلات</span>
              <span data-en="Execution receipts">إيصالات التنفيذ</span>
              <span data-en="Analytics">التحليلات</span>
            </div>
          </article>
          <div class="arch-gate">
            <div>
              <span class="arch-kicker">MANAGED AI API · EARLY ACCESS</span>
              <h3 dir="ltr">Mizan API Gate</h3>
              <p data-en="An independent product for developers: an OpenAI-compatible model gateway, usage keys and funding limits. Commercial activation follows readiness verification.">منتج مستقل للمطورين: واجهة نماذج متوافقة مع OpenAI، ومفاتيح استخدام وحدود تمويل. التفعيل التجاري بعد التحقق من الجاهزية.</p>
            </div>
            <a href="https://ai.mizanconsult.com" class="arch-link">استكشف API Gate <span aria-hidden="true">↗</span></a>
          </div>
        </div>
        <p class="arch-note" data-en="Simplified architecture diagram. External integrations and confirmed outcomes depend on workspace setup and service availability.">مخطط مبسّط للمعمارية. التكاملات الخارجية والنتائج المؤكدة تعتمد على إعداد مساحة العمل وتوافر الخدمة. <span dir="ltr">Intelligence. Connectivity. Accountability.</span></p>
        <div class="hero-ctas">
          <a class="btn" href="/c/mizan-hq" data-en="Try Mizan">جرّب ميزان</a>
          <a class="btn outline" href="#contact" data-en="Discuss your needs">ناقش احتياجاتك</a>
        </div>
      </div>
    </section>

    <section id="product" class="section product-section">
      <div class="container">
        <div class="sec-head">
          <span class="sec-kicker">MIZAN WORKSPACE</span>
          <h2 data-en="Daily tools for your team — not just a phone call.">أدوات يومية لفريقك، مش مجرد مكالمة.</h2>
          <p data-en="Available features depend on your plan and the services connected to your workspace.">تتحدد الوظائف المتاحة حسب الباقة وإعداد الخدمات المرتبطة بمساحة العمل.</p>
        </div>
        <div class="grid-3 grid-4">
          <article class="card">
            <span class="feature-index">01 / VOICE</span>
            <h3 data-en="An assistant that speaks Egyptian Arabic">مساعد يتكلم بالمصري</h3>
            <p data-en="Receive inquiries through a call link and answer from your workspace knowledge.">استقبال الاستفسارات عبر رابط المكالمة، والرد من معرفة مساحة عملك.</p>
          </article>
          <article class="card">
            <span class="feature-index">02 / INBOX</span>
            <h3 data-en="Conversations in one place">محادثات في مكان واحد</h3>
            <p data-en="Follow messages across the channels you connected and enabled, and review requests with your team.">تابع الرسائل عبر القنوات التي ربطتها وفعلتها، وراجع الطلبات مع فريقك.</p>
          </article>
          <article class="card">
            <span class="feature-index">03 / ANALYTICS</span>
            <h3 data-en="Clearer visibility into activity">رؤية أوضح للنشاط</h3>
            <p data-en="Review calls, outcomes and usage according to the data actually available.">راجع سجل المكالمات والنتائج والاستهلاك وفق البيانات المتاحة فعليًا.</p>
          </article>
          <article class="card">
            <span class="feature-index">04 / INTEGRATIONS</span>
            <h3 data-en="Connect your work tools">ربط أدوات شغلك</h3>
            <p data-en="Manage integrations with business services and verify successful operations before confirming them.">إدارة التكاملات مع خدمات الأعمال، والتحقق من نجاح العمليات قبل تأكيدها.</p>
          </article>
        </div>
        <div class="section-actions">
          <a class="btn" href="/login" data-en="Open workspace">افتح مساحة العمل</a>
          <a class="btn outline" href="#contact" data-en="Discuss your needs">ناقش احتياجاتك</a>
        </div>
      </div>
    </section>

    <section id="services" class="section section-alt">
      <div class="container">
        <div class="sec-head">
          <span class="sec-kicker">MIZAN CONSULT</span>
          <h2 data-en="Solutions that integrate with your business">حلول تتكامل مع نشاطك</h2>
          <p data-en="Technical services with a clear scope; availability, customization and integration are defined in the agreement.">خدمات تقنية بنطاق عمل واضح؛ التوافر والتخصيص والتكامل يحددها الاتفاق.</p>
        </div>
        <div class="grid-3">${servicesHtml}</div>
      </div>
    </section>

    <section id="packages" class="section">
      <div class="container">
        <article class="card public-plan" data-plan-summary hidden>
          <div>
            <h2>ميزان للأعمال</h2>
            <p data-plan-price></p>
            <dl>
              <div><dt data-en="Browser voice minutes">مكالمات الويب</dt><dd data-plan-voice></dd></div>
              <div><dt data-en="Customer messages">رسائل العملاء</dt><dd data-plan-messages></dd></div>
              <div><dt data-en="Concurrent calls">مكالمات متزامنة</dt><dd data-plan-concurrency></dd></div>
            </dl>
          </div>
          <a class="btn" href="/signup" data-en="Subscribe">اشترك</a>
        </article>
        <div class="sec-head">
          <span class="sec-kicker" data-en="PACKAGES">الباقات</span>
          <h2 data-en="Choose a starting point, and we will shape the details with you">اختر نقطة البداية، ونبني التفاصيل معك</h2>
          <p data-en="Pricing depends on your needs — contact us for a free quote.">السعر حسب احتياجاتك — تواصل لطلب عرض سعر مجانًا.</p>
        </div>
        <div class="grid-3">${packagesHtml}</div>
        <p class="muted package-note" data-en="Usage limits, concurrency, support, delivery time and third-party fees are defined in the quote. A booking request is not a confirmed booking. No paid work begins before an explicit agreement.">حدود الاستخدام والتزامن والدعم ومدة التنفيذ ورسوم مزودي الخدمة تُحدد في عرض السعر. تسجيل طلب حجز ليس تأكيد حجز. لا تبدأ أعمال مدفوعة قبل اتفاق صريح.</p>
      </div>
    </section>

    <section class="section section-alt" id="privacy">
      <div class="container split">
        <div>
          <span class="sec-kicker" data-en="PRIVACY">الخصوصية</span>
          <h2 data-en="Privacy is part of how the service is designed">الخصوصية جزء من تصميم الخدمة</h2>
          <p data-en="We define protection and permission controls according to each project, and explain data processing and service providers.">نحدد ضوابط الحماية والصلاحيات حسب طبيعة المشروع، ونوضح معالجة البيانات ومزودي الخدمة.</p>
          <p data-en="We encrypt sensitive fields and enforce access controls, and a private deployment inside infrastructure you own is available. These controls alone do not establish every legal compliance requirement.">نستخدم تشفيرًا للحقول الحساسة وضوابط وصول، ويتوفر خيار تجهيز نشر خاص داخل بنية تملكها أنت. لا تعني هذه الضوابط وحدها استكمال كل متطلبات الامتثال القانوني.</p>
          <a href="${legal.privacy}" target="_blank" rel="noopener noreferrer" data-en="Read the privacy policy ←">اقرأ سياسة الخصوصية ←</a>
        </div>
        <div class="card">
          <h3 data-en="From need to delivery">من الحاجة إلى التسليم</h3>
          <ol class="process-list">
            <li data-en="Request a free quote.">طلب عرض سعر مجاني.</li>
            <li data-en="Understand requirements and define scope.">فهم المتطلبات وتحديد النطاق.</li>
            <li data-en="A clear agreement before paid work.">اتفاق واضح قبل العمل المدفوع.</li>
            <li data-en="Delivery, testing and handoff on the agreed schedule.">تنفيذ واختبار وتسليم وفق الجدول المتفق عليه.</li>
          </ol>
        </div>
      </div>
    </section>

    <section id="contact" class="section">
      <div class="container">
        <div class="sec-head">
          <span class="sec-kicker" data-en="CONTACT">التواصل</span>
          <h2 data-en="Let us understand your needs">خلّينا نفهم احتياجاتك</h2>
          <p data-en="Requesting a quote is free, and we will reply as soon as possible.">طلب عرض السعر مجاني، وسنرد في أسرع وقت ممكن.</p>
        </div>
        <div class="split">
          <form id="quote-form" class="card quote-form" aria-label="طلب عرض سعر مجاني" data-en-aria="Free quote request">
            <label><span data-en="Contact name">اسم التواصل</span><input name="name" autocomplete="name" required maxlength="80"></label>
            <label><span data-en="Email">البريد الإلكتروني</span><input name="email" type="email" dir="ltr" autocomplete="email" required maxlength="254"></label>
            <label><span data-en="Business phone (optional)">هاتف الأعمال (اختياري)</span><input name="phone" type="tel" dir="ltr" autocomplete="tel" maxlength="30"></label>
            <label><span data-en="Activity or workspace name (optional)">اسم النشاط أو مساحة العمل (اختياري)</span><input name="organization" autocomplete="off" maxlength="120"></label>
            <label><span data-en="Service needed">الخدمة المطلوبة</span><select name="service" required>
              <option value="" data-en="Choose a service">اختر الخدمة</option>
              <option value="voice-start" data-en="Mizan Voice Start">Mizan Voice بداية</option>
              <option value="voice-growth" data-en="Mizan Voice Growth">Mizan Voice نمو</option>
              <option value="voice-private" data-en="Mizan Voice Private">Mizan Voice Private</option>
              <option value="engineering" data-en="Software &amp; AI engineering">البرمجة والذكاء الاصطناعي</option>
              <option value="automation" data-en="Automation &amp; integration">الأتمتة والتكامل</option>
              <option value="legaltech" data-en="LegalTech &amp; knowledge management">LegalTech وإدارة المعرفة</option>
              <option value="cloud" data-en="Cloud architecture &amp; security">البنية السحابية والأمن</option>
              <option value="general" data-en="Discuss another need">مناقشة احتياجات أخرى</option>
            </select></label>
            <label><span data-en="Brief description of your need">وصف مختصر للاحتياج</span><textarea name="description" required minlength="10" maxlength="2000" rows="4"></textarea></label>
            <div class="honeypot" aria-hidden="true"><label><span>اترك هذا الحقل فارغًا</span><input name="website" tabindex="-1" autocomplete="off"></label></div>
            <p class="notice" data-en="Do not send medical data, secrets or sensitive documents. Data is used to review your request and contact you according to the &lt;a href=&quot;${legal.privacy}&quot; target=&quot;_blank&quot; rel=&quot;noopener noreferrer&quot;&gt;privacy policy&lt;/a&gt;.">لا ترسل بيانات صحية أو أسرارًا أو مستندات حساسة. تُستخدم البيانات لمراجعة طلبك والتواصل معك وفق <a href="${legal.privacy}" target="_blank" rel="noopener noreferrer">سياسة الخصوصية</a>.</p>
            <label class="check"><input name="consent" type="checkbox" required> <span data-en="I have read the privacy policy and request contact about a quote.">اطلعت على سياسة الخصوصية وأطلب التواصل بشأن عرض السعر.</span></label>
            <button class="btn btn-primary" type="submit"><span data-en="Send free quote request">أرسل طلب عرض السعر المجاني</span></button>
            <p id="quote-status" role="status" aria-live="polite"></p>
          </form>
          <aside class="contact-aside">
            <h3 data-en="Let's talk about your project">نتكلم عن مشروعك</h3>
            <p data-en="Requesting a quote is free. We will review your needs and contact you as soon as possible, with no obligation to contract by submitting the request.">${esc(p.quotePromise)}</p>
            <!--mizan:contact-aside--><p class="muted" data-en="Use the quote form alongside to reach our team.">استخدم نموذج طلب عرض السعر للتواصل معنا.</p><!--/mizan:contact-aside-->
            <p data-en="Address: Alexandria, Egypt">العنوان: ${esc(p.city)}، ${esc(p.country)}</p>
            <p class="muted" data-en="Sending a request does not require an account and creates no obligation to contract or pay.">لا يتطلب إرسال الطلب إنشاء حساب، ولا يترتب عليه التزام بالتعاقد أو دفع رسوم.</p>
          </aside>
        </div>
      </div>
    </section>

    <section class="section cta-section">
      <div class="container">
        <div class="cta-band">
          <div class="cta-inner">
            <div>
              <h2 data-en="Start your day where the truth is recorded.">ابدأ يومك من المكان الذي تُسجَّل فيه الحقيقة.</h2>
              <p data-en="Open the operator workspace: conversations with Mizan, the five-source execution ledger, receipts, Glass Box evidence and approval boundaries — in Arabic RTL and English LTR.">افتح مساحة العمل: المحادثة مع ميزان، سجل التنفيذ عبر خمسة مصادر، الإيصالات، أدلة الصندوق الزجاجي وحدود الموافقات — بالعربية من اليمين لليسار والإنجليزية من اليسار لليمين.</p>
            </div>
            <div class="cta-actions">
              <a class="btn btn-light btn-lg" href="/login">
                <span data-en="Open workspace">افتح مساحة العمل</span>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="dir-arrow"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
              </a>
              <a class="btn btn-outline-light btn-lg" href="#contact" data-en="Request a free quote">اطلب عرض سعر مجانًا</a>
            </div>
          </div>
        </div>
      </div>
    </section>
  </main>

  <footer class="footer">
    <div class="container">
      <div class="footer-inner">
        <div>
          <strong style="color:var(--ink)">Mizan Consult · ميزان</strong> —
          <span data-en="Intelligence that turns into work. Interactive examples on this page use illustrative sample data, not production records.">ذكاء يتحوّل إلى عمل. الأمثلة التفاعلية في هذه الصفحة تستخدم بيانات تجريبية توضيحية وليست سجلات إنتاج.</span>
        </div>
        <div class="footer-links">${footerLinks}</div>
      </div>
      <div class="footer-contact">
        <!--mizan:contact-footer--><p><a href="#contact" data-en="Contact form">نموذج التواصل</a></p><!--/mizan:contact-footer-->
        <p data-en="Address: Alexandria, Egypt">العنوان: ${esc(p.city)}، ${esc(p.country)}</p>
      </div>
    </div>
  </footer>

  <dialog class="mizan-dialog" id="guideDialog" aria-labelledby="guideDialogTitle">
    <div class="dlg-head">
      <h2 id="guideDialogTitle">دليل أنواع الإيصالات</h2>
      <button class="icon-btn" id="guideCloseBtn" type="button" aria-label="إغلاق" data-en-aria="Close">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>
    <div class="dlg-body" id="guideDialogBody"></div>
  </dialog>

  <script src="/js/qrcode-generator.js" defer></script>
  <script src="/widget/mizan-hq.js" data-position="right" data-label="اتصل بميزان" defer></script>
  <script src="/js/landing.js" defer></script>
  <script src="/js/quote-form.js" defer></script>
  <script src="/js/account.js" defer></script>
</body>
</html>
`;
}
