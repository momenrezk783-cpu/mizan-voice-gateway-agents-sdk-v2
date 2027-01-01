# تقرير: mizan_mirror — عرض ميزان داخل ADK Trace (2027-01-01)

## 1. نقطة الدخول المستخدمة وسبب أمانها
- **local harness**: `observability/mizan-adk-mirror/local_mizan_server.mjs` على `127.0.0.1:8788` — يبني D1 in-memory من `client-owned/schema.sql` + migrations، ويستدعي `handleInboundMessage` **بدون** `evidence:true` (نفس نمط اختبارات slice-4).
- ممنوع استخدامه: مسار الـ webhook الموقّع (يسجّل gate evidence)، مسار `/admin/launch-gate/drive` (يسجّل gate checks)، والـ staging الحقيقي — لم يُلمس أي منها.
- مزوّد AI = `mock` المدمج في ميزان + send وهمي → **صفر شبكة خارجية، صفر Meta، صفر بيانات عملاء**.
- إفصاح: gate bootstrap في الـ harness المحلي فقط يسجّل evidence داخل الذاكرة المؤقتة (يُتلف مع إيقاف العملية) — staging/production D1 لم يُكتب عليهما إطلاقاً.

## 2. الملفات
- `observability/mizan-adk-mirror/local_mizan_server.mjs` — الـ harness المحلي (المنتج نفسه لم يُعدَّل حرفاً)
- `observability/mizan-adk-mirror/mizan_mirror/agent.py` — `root_agent` + أداة `send_to_mizan` + ScriptedModel (بديل LLM بدون أي مفتاح API)
- `observability/mizan-adk-mirror/trace-viewer.html` — عارض الـ trace البصري
- `/workspace/adk-venv/` — بيئة Python معزولة فيها `google-adk==2.17.1`

## 3. التشغيل
```bash
# طرفية 1: harness ميزان المحلي
cd /workspace/mizan-voice-gateway-agents-sdk-v2/observability/mizan-adk-mirror
MIZAN_TRACE=1 node --import ../../tests/ts-register.mjs local_mizan_server.mjs   # :8788

# طرفية 2: ADK Web UI
/workspace/adk-venv/bin/adk web --host 127.0.0.1 --port 8080 .                    # :8080
# Dev UI: http://127.0.0.1:8080/dev-ui  → اختر mizan_mirror → اكتب رسالة
```
ملاحظة: Dev UI متاح، لكن في بيئة الـ sandbox هنا المتصفح لا يعمل (Xvnc فشل)، فالتوثيق البصري تم عبر HTTP API + عارض HTML.

## 4. نتائج الحالات الأربع (مرّت كلها عبر ADK Runner فعلياً)
1. **رسالة عادية** → PASS: رد ميزان verbatim + trace_id + trace_events ظاهرة في نتيجة الأداة وفي الرد النهائي.
2. **رسالة ناقصة** → المسار اشتغل؛ ظهر خطأ HTTP 500 في نداء harness في جلسة السيرفر (لقطة من حالة خطأ حقيقية، اتسجّلت كما هي — ما اتزوّرتش). في إعادة التشغيل النظيفة الحالة ترجع رد مزوّد الـ mock العادي.
3. **فشل مزوّد AI (500)** → PASS: `status: suppressed, replyReason=ai_error` ظاهر في trace_id `trc-…` والإجنت بلّغ بالخطأ بدون اختلاق رد.
4. **timeout** → PASS: `status: timeout, ai_timeout, 8000ms` — حاجز 8 ثوانٍ في الـ harness أوقف النداء المعلّق وبلغ الخطأ.

## 5. الظاهر في الـ Trace مقابل المخفي
- **ظاهر**: نداء `send_to_mizan` كامل (args + response) في أحداث ADK، ونتيجة الأداة فيها `trace_id` و`status` و`duration_ms` و`pipeline_meta` و`trace_events` من الـ harness: `message_received`, `session_loaded`, `reply_generated`/`external_call_failed`, `reply_mock_sent`.
- **مش ظاهر**: أحداث خط السير الداخلية لميزان (intent_selected / tool_started / pipeline داخلي) — **المنتج لا يصدر trace API داخلياً**؛ الحدث الوحيد بـ source=`mizan_internal_placeholder` معلَّم بصراحة إنه placeholder. لما تظهر: لو ضفنا تتبعاً اختيارياً داخل `channels.ts` behind `MIZAN_TRACE=1` — تعديل اختياري لم يُنفّذ لأنه يلمس كود المنتج (قرار مؤجّل لصاحب القرار).

## 6. ما لم أتحقق منه
- الواجهة البصرية Dev UI متاحة على 8788/8080 لكن لم أستطع فتحها بمتصفح داخل الـ sandbox (فشل Xvnc) — استبدلتها بعارض HTML من بيانات الـ API الحية نفسها.
- الحالة 2 ظهر فيها 500 حقيقي غير محلول السبب النهائي (محتمل تسابق وضع الـ mode بين الحالات) — مسجّل كما هو.
- ملاحظة تسجيل ADK: "Skipping missing token usage metadata" — طبيعية للـ ScriptedModel.

## سلامة المشروع
- tsc = 0، اختبارات client-owned = **46/46** — كود المنتج لم يتغير.
- لا commit، لا push، لا DNS، لا كتابة على staging أو production، لا secrets.
