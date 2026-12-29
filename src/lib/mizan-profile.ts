import { CENTRAL_LEGAL } from './central-legal';

export interface MizanContactEnv {
  MIZAN_CONTACT_EMAIL?: string;
  MIZAN_CONTACT_PHONE?: string;
  MIZAN_CONTACT_PHONE_DISPLAY?: string;
}

export interface MizanContact {
  email: string;
  phone: string;
  phoneDisplay: string;
}

/**
 * Approved public identity. Contact channels are supplied at runtime via Worker
 * environment variables (`MIZAN_CONTACT_EMAIL`, `MIZAN_CONTACT_PHONE`,
 * `MIZAN_CONTACT_PHONE_DISPLAY`) so they remain live on the website without
 * being hardcoded in the repository.
 */
export const MIZAN_PROFILE = {
  name: 'Mizan Consult', status: 'مؤسسة ميزان (تحت التأسيس)',
  website: 'https://www.mizanconsult.com', city: 'الإسكندرية - المنتزه ثالث', country: 'مصر', updated: '2026-11-12',
  quotePromise: 'طلب عرض السعر مجاني. سنراجع احتياجاتك ونتواصل معك في أسرع وقت ممكن، دون التزام بالتعاقد بمجرد تقديم الطلب.',
  privacyNotice: 'المكالمة تستخدم خدمات لمعالجة الصوت. لحماية خصوصيتك، ما تقولش اسمك أو رقمك أو بياناتك الحساسة بصوتك؛ لو احتجنا بيانات هتظهر لك استمارة داخل المكالمة.',
  services: [
    ['Mizan Voice AI', 'مساعدون صوتيون عبر المتصفح للرد من معرفة مساحة عملك، واستقبال طلبات الحجز والمتابعة. ربط الاتصالات وتأكيد الحجوزات يحتاجان تكاملًا وتجهيزًا حسب المشروع.'],
    ['AI Engineering & Mizan Coding', 'هندسة البرمجيات والذكاء الاصطناعي ووكلاء البرمجة وMCP والأنظمة متعددة الوكلاء وواجهات API والاختبارات.'],
    ['Business Automation & System Integration', 'أتمتة العمليات باستخدام n8n وربط التطبيقات وقواعد البيانات والخدمات السحابية عبر APIs وWebhooks.'],
    ['LegalTech & Knowledge Management', 'حلول تقنية للبحث وإدارة المعرفة والعقود والمستندات والالتزامات. ليست ممارسة للمحاماة أو تقديم استشارات قانونية باسم المنصة.'],
    ['Cloud Architecture & Security', 'هندسة Cloudflare Workers وقواعد البيانات والتخزين والمصادقة وضوابط الوصول وحماية البيانات والمراقبة والتشغيل.']
  ],
  packages: [
    ['Mizan Voice بداية', 'للأفراد والأنشطة التي تبدأ استقبال الطلبات عبر المتصفح', ['مساعد صوتي عبر المتصفح', 'إعداد معرفة مساحة العمل والرد على الاستفسارات', 'استقبال طلبات العملاء ولوحة متابعة أساسية']],
    ['Mizan Voice نمو', 'لتخصيص أكبر لسير العمل والمتابعة', ['تخصيص أوسع لسير المحادثة', 'تنظيم طلبات الحجز والمتابعة', 'تقارير وتكاملات ودعم وفق الاتفاق']],
    ['Mizan Voice Private', 'نشر خاص يُجهّز حسب المتطلبات وبعد التقييم الفني', ['نسخة داخل بنية تملكها أنت بواجهة ميزان', 'إعداد الصلاحيات والتشفير', 'خطة تحديث وصيانة وفق الاتفاق؛ ليست خدمة تثبيت فوري']],
    ['Mizan Coding & AI Engineering', 'مشروعات تقنية بنطاق عمل مستقل', ['تطوير البرمجيات والوكلاء الذكيين وMCP', 'الأتمتة والتكاملات المخصصة', 'مخرجات ومراحل وتسليم ودعم تُحدد في الاتفاق']]
  ]
} as const;

export function resolveMizanContact(env?: MizanContactEnv): MizanContact {
  const rawEmail = (env?.MIZAN_CONTACT_EMAIL ?? '').trim();
  const email = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/u.test(rawEmail) ? rawEmail : '';
  const rawPhone = (env?.MIZAN_CONTACT_PHONE ?? '').trim();
  const phone = /^\+[0-9]{7,15}$/u.test(rawPhone) ? rawPhone : '';
  const rawDisplay = (env?.MIZAN_CONTACT_PHONE_DISPLAY ?? '').trim();
  const phoneDisplay = phone ? (rawDisplay || phone) : '';
  return { email, phone, phoneDisplay };
}

export function buildMizanHqFacts(env?: MizanContactEnv): string {
  const contact = resolveMizanContact(env);
  const contactParts = [
    `${MIZAN_PROFILE.website}/#contact`,
    ...(contact.email ? [contact.email] : []),
    ...(contact.phoneDisplay ? [`هاتف التواصل ${contact.phoneDisplay}`] : []),
  ];
  return [
    `${MIZAN_PROFILE.name}: ${MIZAN_PROFILE.status}، في ${MIZAN_PROFILE.city}، ${MIZAN_PROFILE.country}.`,
    'الصفة الحالية مؤسسة تحت التأسيس؛ لا تدّع تسجيل شركة أو ترخيصًا أو اعتمادًا غير موثق.',
    'استخدم الهوية المؤسسية المعلنة فقط: مؤسسة ميزان (تحت التأسيس). لا تخمن أسماء مؤسسين أو مالكين ولا تنسب المؤسسة إلى أشخاص.',
    ...MIZAN_PROFILE.services.map(([name, description]) => `${name}: ${description}`),
    'يمكن إضافة مساعد ميزان الصوتي لموقعك.',
    ...MIZAN_PROFILE.packages.map(([name, description, features]) => `${name}: ${description}. تشمل: ${features.join('، ')}.`),
    'لا توجد أسعار عامة ثابتة؛ عرض السعر مجاني حسب احتياجاتك، والرد في أسرع وقت ممكن دون وعد بمدة محددة. لا تخترع أسعارًا أو حدود دقائق أو خصومات.',
    `للتواصل وطلب عرض سعر: ${contactParts.join(' أو ')}.`,
    'النسخة الخاصة مشروع تجهيز ونشر داخل بنية يملكها العميل؛ لا تدّع أنها مفعلة فورًا. تسجيل طلب موعد ليس تأكيد حجز.',
    `تعريف النشاط: /about، الخصوصية: ${CENTRAL_LEGAL.privacy}، الشروط: ${CENTRAL_LEGAL.terms}. نحدد ضوابط الحماية حسب المشروع ولا ندعي امتثالًا قانونيًا كاملًا.`
  ].join('\n');
}

export const MIZAN_HQ_FACTS = buildMizanHqFacts();
