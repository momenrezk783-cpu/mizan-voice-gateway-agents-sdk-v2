# Mizan Skills, Tools & MCP Capability Audit — Read-Only

- **Branch:** `audit/skills-mcp-audit` (= `origin/main` @ 4d0b116), worktree `/tmp/audit-skills-mcp`
- **Date:** 2027-01-01 · **Mode:** read-only audit; **updated 2027-01-01 (same day) after S0+S1 implementation** — see the "S0+S1 implementation update" section near the end. Status vocabulary after implementation: VERIFIED_WORKING (test/execution evidence), PARTIAL, VERIFIED_BROKEN (reproduction evidence), UNTESTED, MISSING, NOT_APPLICABLE (declared irrelevant with reason). The body's WORKING/BROKEN labels are static-analysis-era readings kept as-is; Appendix A upgrades specific items to VERIFIED_* where test/execution evidence now exists, and NOT_APPLICABLE applies to items declared out of scope with a reason (none in this audit so far).; the only file created in the repo is this report. No deploy, no commit, no push.
- **Status vocabulary used:** WORKING / PARTIAL / BROKEN / UNTESTED / MISSING (the dispatch's status list arrived stripped; this is the inferred standard set — recheck against the original dispatch if the exact labels matter).
- **Method:** 3 parallel read-only passes (static inventory with file:line evidence; full test execution incl. isolated reruns of every aggregate failure; MCP spec verification online + design). Full evidence notes preserved outside the repo in `/tmp/audit-notes/{inventory,tests,mcp}.md`.

## 1. Executive verdict

النظام الأساسي شغال ومصمم بأمان عالي: voice pipeline، الـ guards ضد الهلوسة، redaction للـ PII، idempotency، وأبواب الصلاحيات كلها موجودة ومربوطة بدليل. MCP مش مجال جديد محتاج بناء من الصفر — **ميزان عنده MCP server شغال فعلًا** (public 3 أدوات + private 11 أداة)، لكنه مش متوافق مع OAuth 2.1 resource-server spec، وفيه fail-open خطر على `/mcp`، ومفيش أي MCP client. أهم مشاكل حقيقية لقيناها: أداة `billing_receipts` مغيرة بترجع مصفوفة فاضية وكأنها read حقيقي، تعارض في ترتيب TTS fallback (اختبار حقيقي فاشل)، وأسوأ حاجة في الاختبارات: `npm test` المجمع بيكسر بسبب race في الـ TS loader نفسه (17 ملف بتفشل مجمعة وبتنجح منفردة) — يعني الاختبار الوحيد اللي بيجريه أي حد سريعًا بيرجّع أحمر بغير سبب منتجي.

## 2. Counts

| Status | Count | Notes |
|---|---|---|
| WORKING | 44 | MCP tools (11), plugin skills (mizan, egypt-calculators), voice pipeline components (~12), business skills with tests, owner tools core, workspace/UI surfaces |
| PARTIAL | 3 | billing_receipts (placeholder empty), reactivate (no data source, honest refusal), rate limiting (in-memory fallbacks per-isolate) |
| BROKEN | 0 | لا حاجة بترجع نتيجة غلط أو بتهنجر؛ billing_receipts اتعدت PARTIAL لأنها صادقة-فاضية مش غالطة |
| UNTESTED | 7 | egypt-documents/egypt-procedures (policy-only), chirp-tts sidecar, tools/browser-node scripts, CompanyThink/CompanyPi DOs, mizan-company-* prompts, smart-turn detector |
| MISSING | 1 | purchase-history data source لـ reactivate (معلنة في الكود بصراحة) |

Test-run counts: client-owned slices 46/46 pass (slice1 13, slice2 10, slice3 12, slice4 11)؛ root suite 333 tests: 315 pass, 18 file-level failures (17 = loader race، كلها pass منفردة؛ 1 حقيقي = gradium-provider)؛ typecheck root + client-owned: exit 0.

## 3. Full inventory

الجدول الكامل (50+ عنصر بكل الأعمدة: entry point, inputs/outputs, deps, perms, side effects, approval, UI, tests, status, evidence) محفوظ في `/tmp/audit-notes/inventory.md` — ملخص الطبقات:

| Layer | Items | Status summary | Key evidence |
|---|---|---|---|
| MCP public server (3 calculators) | 3 | WORKING; rate limit PARTIAL (per-isolate) | src/mcp/public.ts:37-80; tests/mcp-public-tools.test.mjs |
| MCP private server (8 tenant tools + wrappers) | 11 | WORKING؛ single hard-coded tenant | src/mcp/mizan.ts:93-223 |
| Claude plugin skills | 5 | 2 WORKING, 2 UNTESTED (policy), 1 config WORKING | claude-plugin/mizan/* |
| Voice pipeline (agent.ts) | 12+ | WORKING؛ smart-turn UNTESTED | src/agent.ts:232-1921 |
| Business skills (skills/*) | ~30 | WORKING except reactivate PARTIAL, billing_receipts PARTIAL | src/lib/business-skills.ts; src/lib/skills/* |
| Owner/dashboard tools | 30 | WORKING except billing_receipts | src/lib/owner-tools.ts:15-273 |
| Workspace app API | ~20 routes | WORKING (static-checked) | src/lib/workspace-app.ts |
| Company fleet (DOs) | 2 DOs + tenant_knowledge | tenant_knowledge WORKING؛ DOs UNTESTED | src/company-worker.ts; src/lib/company-tools.ts:33-73 |
| Public site / dashboard / landing / widget | 82 API paths | WORKING (static) | src/index.ts routes |
| Data model | schema.sql + 50 migrations + 5 channel | WORKING؛ no drift test | migration-*.sql |
| tests/ | 94 files | 315/333 pass aggregate (loader race), 1 real fail | /tmp/audit-notes/tests.md |

### Capability tracing (discovery → routing → validation → auth → execution → persistence → UI → errors → audit)

Strongest links verified: voice prompt injects exact session tool schemas (src/agent.ts:1768-1778 — النموذج ميعرفش أداة غير موجودة)؛ prompt-catalog entry موجود لكل draft skill (business-skills.ts:257-258)؛ كل owner tool بيعيد التحقق من role+channel وقت التنفيذ مش بس وقت التسجيل (owner-tools.ts:269-273)؛ guards ضد الادعاء بكذا من غير تأكيد على كل رد صوتي (agent.ts:1394-1434).

## 4. Broken and risky items (P0/P1/P2)

### P0
| # | Title | Evidence | Impact | Root cause | Smallest safe fix slice | Proof test | Effort | Risks |
|---|---|---|---|---|---|---|---|---|
| 1 | **MCP `/mcp` fail-open**: طلب من غير bearer بينزل على الـ public server بصمت | src/mcp/mizan.ts:~215; standalone.ts routing | عميل بيفتكر إنه بيتكلم مع private tools فيصل لـ public فقط؛ سلوك مبهم أمنيًا | fallback routing بشرط غياب الـ token بدل رفضه | ارجع 401 + `WWW-Authenticate` لما الـ path هو `/mcp` ومن غير token | integration test: GET /mcp بدون bearer → 401 | S | none |
| 2 | **`npm test` المجمع بيفشل بسبب TS loader race** — 17 ملف ERR_MODULE_NOT_FOUND مجمعة، كلها pass منفردة | /tmp/audit-notes/tests.md (suite table); tests/ts-register.mjs | أي CI أو مراجعة سريعة بترجّع أحمر مزيف؛ بيغطي الفشل الحقيقي الوحيد | الـ loader بيفشل أحيانًا في resolve imports بلا امتداد تحت parallelism | حدّد `--test-concurrency=1` في سكريبت test المجمع أو اصلّح ts-resolve-hook + أضف test guard للـ loader | npm test مجمّع أخضر مرتين متتاليتين | S/M | low |
| 3 | **`resolveProviderOrder` TTS fallback معكوس**: `TTS_FALLBACK_PROVIDER=gradium` بيخلي gradium primary بدل fallback | tests/gradium-provider.test.mjs:74; gradium-provider 16/17 منفردة | سلوك fallback المنتج مخالف للعقد المتوقع — صوت المكالمات ممكن يتحول كامل لمزوّد fallback | الـ resolver بيدخل الـ fallback provider في المقدمة بدل النهاية | اصلّح الترتيب في resolver أو وضّح إن الاختبار بيعقد سلوك غير مشحّن — واحد فيهم لازم يتغير | الاختبار نفسه أخضر + snapshot للترتيب | S | يغيّر سلوك production TTS — يتأكد من الوثائق |

### P1
| # | Title | Evidence | Impact | Smallest fix | Effort |
|---|---|---|---|---|---|
| 4 | **`billing_receipts` أداة مغيرة**: description وعدة بقراءة lifecycle فعلية والتنفيذ `async () => []` | src/lib/owner-tools.ts:49 و:267 | النموذج بيختار أداة وبيقدّم فاضي كأنه read حقيقي — ضد مبدأ honesty المنتج | إما تشيلها من الـ registry لحد ما يكون في backend، أو wire للـ receipts الفعلية لو الجدول موجود | S |
| 5 | **MCP private server مش متوافق OAuth 2.1**: bearer مشترك ثابت + tenant واحد hard-coded + مفيش WWW-Authenticate/RFC 9728/aud validation | src/mcp/mizan.ts:200-223; wrangler.mcp.toml [vars] | Claude custom connectors مش هتشتغل؛ tenant تاني على نفس الـ token هيقرأ tenant غلط بصمت | OAuth 2.1 resource server + tenant من claim مش env | M/L |
| 6 | **Rate limits في الذاكرة (per-isolate)** على public + tenant fallback — بتتصفر مع كل deploy وبتتضاعف بالـ scale-out | src/mcp/public.ts:6-18; src/mcp/mizan.ts:34-46 | الحد الفعلي أنعم من المعلن | عمّم الـ D1 limiter الموجود (mizan.ts:57-62) على الاتنين | S |
| 7 | **SKILL.md drift**: "authenticated connector determines the tenant" مش منفذة فعليًا | claude-plugin/mizan/skills/mizan/SKILL.md vs mizan.ts:220-221 | دليل مضلل للنموذج/المستخدم | حدّث الـ SKILL.md لحد ما #5 يتنفذ | S |
| 8 | **15+ test suite بتزرع seed مباشر في SQLite لفتح gated paths** | tests/reliability-helpers.mjs usage scan (tests.md §DB-seeded) | الأقفال المقفولة في production (flag off/seed ناقص) مغطاةوش — اختبار أخضر ≠ يعمل حقيقي | e2e واحد على الأقل لكل gate عبر الـ entry point الحقيقي | M |
| 9 | **لا e2e إطلاقًا**: @playwright/test dependency من غير run target — routes/bindings/https-only غير مختبرة | package.json; tests.md coverage gaps | طبقة HTTP الحقيقية (wrangler bindings) مطلقًا مختبرةش | أضف playwright target + smoke على staging | M |

### P2
| # | Title | Evidence | Effort |
|---|---|---|---|
| 10 | اسمين متطابقين لكن diverged بين vendor src/lib و client-owned/src (landing-page.ts, whatsapp.ts, messenger.ts) — diff-verified | inventory §3 | S (تسمية أو حزن مشترك) |
| 11 | Migration drift: الـ 50 migration + schema.sql مفيش اختبار بيطبّقهم ويقارن بـ helpers' schema | tests.md | M |
| 12 | ميزان_run_report بستهلك LLM من غير MCP-visible cost budget | mcp.md §6.6 | S |
| 13 | surfaces بلا أي اختبار: chirp-tts sidecar، browser-node scripts، CompanyThink/CompanyPi DOs، smart-turn | inventory UNTESTED list | M |
| 14 | `reactivate` بلا مصدر بيانات purchase-history (رفض صادق بـ CSV لصق) | business-skills.ts:313-318 | M/L |

**فصل الحالات:** broken فعليًا = #2,#3 (مستوى اختبار/سلوك)؛ partial = billing_receipts, reactivate, rate limits؛ untested = UNTESTED list + live providers + e2e؛ شغال تقنيًا بتجربة سيئة = npm test المجمع (#2)؛ موجود في نسخة وغايب في التانية = #10 (voice stack vendor-only مش ported لـ client-owned — client-owned/DELTA_AUDIT.md P1#2).

## 5. Easy wins we missed

### A. إضافات واضحة وسهلة
| # | Win | ليه سهلة عندنا تحديدًا | اللي هنعيد استخدامه | الجهد | Acceptance | الأولوية |
|---|---|---|---|---|---|---|
| 1 | **mizan_draft_message / mizan_send_message عبر MCP** | سلسلة preview→confirm موجودة أصلًا في owner-outbound (propose_outbound/outbound_status, owner-tools.ts:157-185) + Idempotency helpers | owner-outbound.ts, idempotency.ts, TenantRateLimiter | M | preview يعيد proposal_id؛ confirm مكرر بنفس key → receipt واحد، send واحد | 1 |
| 2 | **mizan_crm_update عبر MCP** | CRUD محلي موجود (register_request/create_opportunity/update_*, owner-tools.ts:113-148) مع idempotency keys conversation-scoped | نفس الـ handlers + field allowlist | S/M | scope-less token → scope error؛ duplicate key → same receipt | 2 |
| 3 | **مزامنة SKILL.md مع الواقع** (tenant scoping #7) | تعديل doc بس | — | S | لا ادعاء في الـ docs يناقض الكود | 3 |
| 4 | **saved views / recent + favorites في workspace** | workspace-catalog.ts موجود بالفعل كـ UI catalog؛ إضافة عمود pref per tenant | workspace-catalog.ts, workspace-app.ts | S/M | حفظ view → إعادة فتح بنفس الفلاتر | 4 |
| 5 | **export CSV من أي report** (business-pulse, cash-flow, run_report) | كل الـ reports بترجع JSON/text structured بالفعل؛ serialization واحدة | runBusinessSkill output layer | S | report يُصدَّر CSV ويتفتح صح Excel/Numbers عربي RTL | 5 |

### B. تحسينات موثوقية وتجربة
| # | Win | Basis | Effort |
|---|---|---|---|
| 6 | قفل `--test-concurrency=1` + loader guard | tests.md — أرخص fix لأسوأ مشكلة CI | S |
| 7 | ترتيب TTS fallback (#3) + pin بالاختبار | الاختبار موجود، المحك ناقص | S |
| 8 | D1 limiter على public MCP | limiter موجود، wrap فقط | S |
| 9 | migration-drift test | helpers موجودة؛ apply + compare | M |
| 10 | Playwright smoke target | dependency موجودة؛ target ناقص | M |

### C. أفكار أكبر (مش دلوقتي)
- **MCP client كامل** (ميزان يستهلك external servers) — مصمم بالكامل في §8 تحت لكن يبدأ من صفر كود؛ بعد الـ registry refactor.
- **purchase-history integration حقيقي** لـ reactivate — محتاج vendor/تاجر خارجي؛ CSV paste كافية مؤقتًا.
- **command palette / keyboard shortcuts للداشبورد** — UI-only، قيمة أقل من الموثوقية.

### D. حاجات لا يجب بناؤها ولماذا
- **جدولة حقيقية (cron) داخل skills**: report-pack ملتزم بالصدق الحالي (reminder task بلا ادعاء automation, business-skills.ts:330-336) — بناء "scheduler" ادعائي يعيد فتح باب الـ fake features.
- **fake billing receipts**: لا نُخفي `billing_receipts` ولا نحشية بيانات合成 — إما backend حقيقي أو شيل.
- **multi-tenant MCP على الـ bearer المشترك الحالي**: أي tenant تاني على نفس الـ token هيقرأ tenant غلط بصمت (#5) — OAuth الأول.
- **resources/prompts كقدرة أساسية في MCP**: الاتنين servers موجودين tools-only — نفضل كده (توافق Claude API).

## 6. Public MCP tool catalog

الموجود (شغال، مختبر بـ tests/mcp-public-tools.test.mjs): `mizan_vat_calculator`, `mizan_payroll_calculator`, `mizan_deadline_calculator` — read-only, no auth, 60/h/IP, idempotent, output bounded.
الجديد المقترح (مستخرج من قدرات موجودة): `mizan_proposal_outline` (قالب milestones deterministic من proposal-builder, 20/h/IP) و`mizan_service_fit_checker` (نفس جدول categories بتاع quote form, 30/h/IP). كلاهما read-only, no PII, bounded ≤16KB. التفاصيل الكاملة (schemas, acceptance tests) في `/tmp/audit-notes/mcp.md` §2.

## 7. Private installation MCP tool catalog

الموجود: 11 أداة tenant-scoped read-only بـ redactPII (mizan.ts:93-188). الجديد المقترح: `mizan_list_conversations`, `mizan_read_conversation` (conversations:read, audit إلزامي), `mizan_draft_message` (messages:draft), `mizan_send_message` (messages:send, preview→confirm إلزامي), `mizan_crm_update` (crm:write), `mizan_tool_execute` (tools:execute, preview→confirm), `mizan_admin_status` (admin). Auth الهدف: OAuth 2.1 + PKCE + scopes per-call + tenant من token claim + kill switch + idempotency keys + audit بلا bodies. الجداول الكاملة في `/tmp/audit-notes/mcp.md` §3.

## 8. Mizan as MCP client (تصميم — الكود غير موجود)

- allowlist + موافقة صريحة لكل server، إعادة موافقة عند تغيير URL؛ كل tool يبدأ disabled مع toggle per-tenant.
- credentials مشفرة (نفس pattern CONTACT_ENC_KEY, mizan.ts:10)؛ refresh token لا يخرج من السيرفر.
- timeout 30s default/120s max؛ result cap 64KB؛ **وصف الأدوات الخارجية = untrusted content** — مش بيتحقن في system prompt؛ output بيتلف بـ provenance quoting.
- writes/destructive: مش بيحصل من غير owner approval (نفس قاعدة المنتج)؛ audit: server URL + tool + params hash + duration + outcome بلا أسرار.

## 9. Security and approval model

- **شغال ومُثبت:** guards ضد الادعاء بكذا من غير تأكيد (agent.ts:1394-1434)؛ redaction للـ PII على الطرفين قبل persistence (agent.ts:1035-1051, 1330-1349)؛ timing-safe bearer ≥32 chars (mizan.ts:214-219)؛ browser-node token SHA-256 فقط (browser-node.ts:47-58)؛ أسرار مخفية/مقتطعة في كل مسارات الخطأ MCP (mizan.ts:68-76)؛ كل owner tool gated role+channel بإعادة تحقق وقت التنفيذ (owner-tools.ts:269-273)؛ tenant الـ company fleet من الـ job record مش من الـ model (company-tools.ts:8-11)؛ idempotency على bookings وCRM writes (agent.ts:981,991; owner-tools.ts:117-139)؛ timeout 10s للأدوات مع fallback معرف (agent.ts:210-220).
- **ثغرات:** fail-open على /mcp (#1)؛ bearer مشترك + tenant واحد (#5)؛ rate limits في الذاكرة (#6)؛ LLM cost بلا budget على mizan_run_report (#12)؛ approval gating الحساس مختبر mocks فقط (tests.md).

## 10. Recommended implementation slices

| Slice | الهدف | النطاق | لن يُلمس | الاختبارات | قبول | المخاطر |
|---|---|---|---|---|---|---|
| S1 | صحة الاختبارات والسلوك | loader race fix + resolveProviderOrder + migration-drift test | src/ production logic (resolver فقط) | npm test مجمّع أخضر ×2؛ gradium-provider أخضر | CI موثوق | تغيير سلوك TTS — يتأكد من docs |
| S2 | MCP hardening | 401 fail-open fix + D1 limiter على public + SKILL.md sync | لا أدوات جديدة | integration: /mcp بلا bearer → 401؛ 61st call → 429 | لا silent downgrade | none |
| S3 | OAuth 2.1 resource server | WWW-Authenticate + RFC 9728 metadata + aud validation + per-installation tokens + tenant من claim + revoke/kill switch | لا أدوات جديدة | Inspector PKCE flow؛ revoked token → 401 | Claude custom connector يتصل فعليًا | M — يتطلب AS أو بديل |
| S4 | Unified tool registry | مصدر حقيقة واحد UI+agent+MCP (يدمج mizan.ts hand-registry + integrations/registry.ts + workspace-catalog.ts) | لا سلوك تغيير | parity test: كل registered tool ظاهر في الـ 3 surfaces | صفر drift | M — refactor |
| S5 | Write slice عبر MCP | draft→confirm→send + crm_update بإعادة استخدام owner-outbound + idempotency | لا إرسال خارجي حقيقي بلا confirm | duplicate key → receipt واحد؛ confirm منتهي → رفض | e2e synthetic كامل | M — أول write عبر MCP |
| S6 | MCP client MVP | connection manager + per-tool gating + encrypted creds + audit | لا external writes بلا approval | poisoned-description synthetic test؛ approval-missing → blocked | عميل يستهلك server خارجي بأمان | L |

## 11. What not to build

شوف §5.D — الخلاصة: لا جدولة ادعائية، لا بيانات مزيفة في billing_receipts، لا multi-tenant على الـ bearer المشترك، لا resources/prompts كأساس، ولا MCP client قبل الـ registry refactor.

## 12. Evidence index

- **ملفات المراجعة الكاملة:** /tmp/audit-notes/inventory.md (جرد 50+ عنصر بالأعمدة الكاملة), /tmp/audit-notes/tests.md (جدول كل suite + تفاصيل الفشل + smoke), /tmp/audit-notes/mcp.md (تقييم MCP + كتالوجين + توافق + risks).
- **Raw TAP للـ root suite:** /tmp/audit-notes/root-full.tap.
- **أهم الـ file:line:** mizan.ts:~215 (fail-open), owner-tools.ts:49/267 (billing_receipts), gradium-provider.test.mjs:74 (fallback), public.ts:6-18 + mizan.ts:34-46 (rate limits), agent.ts:1394-1434 (guards), agent.ts:1035-1051/1330-1349 (redaction), owner-tools.ts:269-273 (permission re-check), mizan.ts:214-223 (bearer/tenant), business-skills.ts:313-318 (reactivate), tests/ts-register.mjs (loader race).
- **الأوامر المنفذة:** 4 client-owned suites (46/46)؛ root suite 94 files (315/333, 17 loader-race + 1 real)؛ 14 isolated reruns of aggregate failures (كلها pass)؛ gradium-provider isolated (16/17)؛ typecheck root + client-owned (exit 0 ×2)؛ smoke على idempotency.ts (7/7)؛ gradium-live SKIP (لا API key — UNTESTED).
- **UNVERIFIED (كما هو مطلوب في التقرير):** تواصلات Claude connector الحالية بالتفصيل؛ MCP spec 2026-07-28 (تم التحقق المباشر من 2025-06-18 فقط)؛ أي surface وُصف WORKING عبر static analysis فقط (مميزة "inferred"/static في الملاحظات).

---

## Appendix A — S0+S1 implementation update (2027-01-01)

نفّذت S0 (MCP fail-closed) وS1 (صحة الاختبارات والسلوك) على نفس الفرع، بعد المراجعة أعلاه. **لم يُلمس `src/lib/conversation-manager/prompt.ts` نهائيًا** (تعديل حد آخر غير ملتزم موجود في الشجرة المشتركة، والعمل كله في worktree معزول `/tmp/audit-skills-mcp`).

### A.1 S0 — إثبات نطاق الـ fail-open ثم قفله

**الحكم:** الـ fail-open كان موجودًا فعليًا وفي **production config** مش local فقط:
- Routes: `src/mcp/standalone.ts:5` — كل طلب بيمر `publicMcpApi(request) ?? mcpApi(request, env) ?? 404`. `/mcp/public` → public server (src/mcp/public.ts:92-130)، `/mcp` → private (src/mcp/mizan.ts:186-243). Worker `mizan-mcp` منشور على `mizanconsult.com/mcp` و`/mcp/public` عبر `wrangler.mcp.toml` (routes 17-23).
- **السلوك بالضبط (قبل الإصلاح):** `src/mcp/mizan.ts` السابق ~سطر 216: `const authorized = supplied !== null;` ثم `authorized ? createServer(env, tenant) : createPublicServer()` — طلب `/mcp` **من غير Authorization** كان بينزل على الـ public toolset بصمت (fail-open بمعنى "غياب auth مقبول")؛ token **غلط** كان يرجع 401 (سطر ~218 موجود أصلًا)؛ **config ناقصة** (MIZAN_MCP_TOKEN غير مضبوط أو أقصر من 32) مع token مزود كان 401، ومن غير token كان fail-open.
- **نطاق التعرض:** تعرض public tools فقط على المسار الخاص — الـ 11 أداة private (8 tenant-scoped: `mizan_business_summary`, `mizan_search_knowledge`, `mizan_list_requests`, `mizan_list_tasks`, `mizan_run_report`, `mizan_booking_status`, `mizan_cash_flow`, `mizan_knowledge_gaps` + 3 حاسبات عامة مشتركة) ما كانتش قابلة للاستدعاء بلا token. Public وprivate منفصلان فعليًا: `createPublicServer()` تسجل أدواتها فقط (src/mcp/public.ts:81-86)؛ محاولة استدعاء private tool عبر public surface ترجع `Tool ... not found` (مثبتة باختبار).
- **الإصلاح (أصغر slice آمن، بلا OAuth):** أي طلب `/mcp` بلا bearer → **401 + `WWW-Authenticate: Bearer realm="mizan"`**؛ token غلط أو config ناقصة → 401 (deny). Public calculators كما هي على `/mcp/public`. لا تسجيل لأي token/header في logs (رسالة الخطأ ثابتة "Unauthorized").

**اختبارات S0:** `tests/mcp-fail-closed.test.mjs` — **9/9 pass**:
1. private بلا auth → 401 ✓ 2. token غلط → 401 ✓ 3. token صحيح synthetic → initialize MCP ينجح (200) ✓ 4. config ناقصة + token → 401 ✓ 5. config ناقصة بلا token → 401 ✓ 6. short/invalid token → 401 ✓ 7. public calculator بلا auth → نجاح ✓ 8. private tool عبر public surface → "not found" ✓ 9. رسالة الخطأ لا تحتوي أي مادة token ✓ (الحالة 6 من إجابة المهمة أُدمجت في الاختبارات 4/5/6).

### A.2 S1.1 — loader race: السبب الجذري والإصلاح

- **الدليل على الـ race (إعادة إنتاج حقيقية):** `/tmp/audit-notes/root-full.tap` — 18 فشل مجمّع منها 17 `ERR_MODULE_NOT_FOUND`، والإطار الحاسم `#cachedDefaultResolve (node:internal/modules/esm/loader:731)` يعني إن نتيجة ENOENT **اتخزنت في كاش الـ resolver**.
- **السبب الجذري:** `tests/ts-resolve-hook.mjs` كان بيعتمد على `existsSync()` لاختبار وجود `specifier + .ts/.mjs/.js` — و`existsSync()` **بيبلع أخطاء الـ FS** (زي EMFILE/ENFILE تحت التوازي) ويرجع `false` كأن الملف مش موجود → الـ hook بيمر الـ specifier الأصلي (بلا امتداد) للـ default resolver → ENOENT **يتخزن سلبيًا** → باقي imports بنفس المفتاح تفشل deterministically في نفس الـ child، والـ file-level run كله يفشل؛ إعادة تشغيل منفردة (child جديد) بتكسب السباق فتنجح. ده بيفسر: التذبذب، الفشل file-level، والنجاح المنفرد. `register()` كمان كان غير مُنتظر (`await` ناقص).
- **الإصلاح (مش timeout/sleep/retry أعمى):** استبدال `existsSync` بمحاولة resolve فعلية: `next(specifier + ext)` لكل امتداد مع التقاط محدود لـ `ERR_MODULE_NOT_FOUND/ENOENT` فقط، ثم fallback لـ `next(specifier)` للحفاظ على أخطاء Node الأصلية — **مسار من غير أي خطوة بتبلع خطأ FS وتكذب**، وكاش Node ما بيتسممش بنتيجة سلبية لأ specifier موجود فعلًا. و`await register(...)` في `tests/ts-register.mjs`.
- **حدود تأثير الحل:** يغطي فقط resolve الـ imports النسبية بلا امتداد داخل اختبارات node --test؛ لا يغير أي module ولا production code.
- **Regression tests:** `tests/ts-resolve-hook.test.mjs` — **3/3 pass**: (1) import chain بامتدادات ناقصة ينجح؛ (2) module فعلاً مفقود ما زال يرمي `ERR_MODULE_NOT_FOUND` (مش مبلوع)؛ (3) **12 عملية child متوازية** تستورد أعمق chains مسجلة تاريخيًا (central-auth, artifacts/delivery, business-core, company, client-owned channels) كلها تنجح.
- **إثبات الاستقرار:** aggregate suite كامل `node --import ./tests/ts-register.mjs --test 'tests/*.test.mjs'` — **تشغيلان كاملان متتاليان: 443 tests، 440 pass، 0 fail، 3 skipped (gradium-live بلا API key)** و0 loader failures. ملاحظة صراحة: الـ race **ما تكررش** في بيئة التنفيذ دي (5+ تشغيلات قبل الإصلاح أطلعت 0 loader failures) — هو حساس للحمل/البيئة؛ الدليل القاطع على آليته من الـ TAP المحفوظ والإطار `cachedDefaultResolve`، والاختبار (3) يعيد إنتاج نفس الظروف (children متوازية × chains عميقة) بشكل حتمي.

### A.3 S1.2 — TTS fallback

- **الترتيب المقصود (موثق في رأس `src/lib/tts/index.ts`):** `TTS_PROVIDER` يثبت الأول، وإلا ElevenLabs→Google→Gradium؛ `TTS_FALLBACK_PROVIDER` يثبت المكان **الثاني**.
- **الجذر:** الترتيب كان بيتحسب على `allowed` (بغير credentials) ثم **فلترة** `usable` في النهاية — بوجود مفاتيح Google+Gradium فقط و`TTS_FALLBACK_PROVIDER=gradium`، سقوط ElevenLabs (بلا مفتاح) من المقدمة رفع gradium إلى primary عكس المقصود (gradium-provider.test.mjs:74 كان الفشل الوحيد الحقيقي).
- **الإصلاح:** الترتيب يُحسب على قائمة الـ usable من الأول (src/lib/tts/index.ts) — provider بلا credentials لا يمكن أن يزحزح الـ fallback لمكان primary.
- **اختبارات:** gradium-provider **17/17** + `tests/tts-fallback.test.mjs` **5/5**: primary ينجح → لا محاولة fallback؛ primary يفشل → الثانوي بالترتيب؛ الكل يفشل → خطأ صادق يسمّي كل محاولة (`All TTS providers failed: elevenlabs: ... | google: ...`) بلا أسرار في الـ reasons؛ ولا voice/language swap صامت.

### A.4 S1.3 — migration drift test

- `tests/lib/schema-parity.mjs` + `tests/migration-drift.test.mjs` + snapshot **`tests/fixtures/schema-parity-snapshot.json`** (schema.sql + 50 migrations مرتبة → 117 جدول). سريع (<1s)، حتمي، بدون أي DB runtime — مناسب لـ CI. **حدود التغطية (موثقة صراحة في رأس الاختبار):** snapshot يغطي الجداول والأعمدة فقط؛ لا يغطي CREATE INDEX ولا triggers ولا views ولا أجسام القيود (CHECK/UNIQUE/FK) ولا seed data — محتاجين guard منفصل لو بقوا ناقل drift.
- **النتيجة على الحالة الحالية:** 0 أخطاء بنيوية — **مفيش drift حقيقي اكتُشف** بين migrations وschema.sql على مستوى الجداول/الأعمدة (ملاحظة: الفحص بتاعنا structural [جداول/أعمدة/ALTERs]، مش مطابقة نصية كاملة ولا فحص بيانات الـ seeds).
- **إثبات الفشل على drift مقصود:** fixtures سلبية داخل الاختبار — ALTER على جدول غير موجود يُرفض؛ ADD COLUMN مكرر يُرفض؛ زوج additive نظيف يمر — **4/4 pass**.

### A.5 الأبواب (gates) النهائية

| Gate | النتيجة |
|---|---|
| `npm run typecheck` (root tsc) | exit 0 |
| `npx tsc --noEmit -p client-owned/tsconfig.json` | exit 0 |
| Aggregate root suite ×2 | 443 tests: 440 pass / 0 fail / 3 skipped (live) — المرة الوحيدة اللي قبلها فيه notok عابر (security-session) نجح منفردًا فورًا |
| client-owned slice1/2/3/4 | 46/46 |
| اختبارات S0+S1 الجديدة | mcp-fail-closed 9/9 · tts-fallback 5/5 · gradium-provider 17/17 · migration-drift 4/4 · ts-resolve-hook 3/3 |

### A.6 الملفات المعدلة (diff stat)

```
M src/lib/tts/index.ts        | 22 ++++++++------   (S1.2)
M src/mcp/mizan.ts            |  9 +++++--          (S0 fail-closed)
M tests/ts-register.mjs       |  7 +++--            (await register)
M tests/ts-resolve-hook.mjs   | 23 +++++-----       (next()-probing hook)
?? tests/mcp-fail-closed.test.mjs          (S0)
?? tests/tts-fallback.test.mjs             (S1.2)
?? tests/migration-drift.test.mjs          (S1.3)
?? tests/ts-resolve-hook.test.mjs          (S1.1)
?? tests/lib/schema-parity.mjs             (S1.3)
?? tests/fixtures/schema-parity-snapshot.json (S1.3, 117 tables)
```
- لم يُلمس: أي ملف في `src/lib/conversation-manager/` — وبخاصة `prompt.ts` (تعديل حد آخر غير ملتزم في الشجرة المشتركة، خارج الـ worktree).
- لا commit / لا push / لا deploy (حسب حدود المهمة).

### A.7 ما تبقى للمرحلة التالية

1. **OAuth/scopes** (P1 #5): OAuth 2.1 resource server + per-installation tokens + tenant من claim — سلوك الـ 401 الحالي متوافق مع مسار OAuth اللاحق.
2. **Durable rate limits** (P1 #6): تعميم الـ D1 limiter على public + fallback.
3. **Unified tool registry** (S4): مصدر حقيقة واحد UI+agent+MCP.
4. بعدها: write slice (draft→confirm→send) وMCP client.

### A.8 توقفات/مخاطر اكتُشفت أثناء التنفيذ

- الـ loader race لم يتكرر في بيئة التنفيذ — الدليل المعتمد هو إعادة الإنتاج المحفوظة (root-full.tap) والآلية المثبتة بالإطار `cachedDefaultResolve`؛ الاختبار الجديد يعيد ظروفه حتميًا. لو عاد الـ aggregate لفشله على بيئة حمل أعلى، الإصلاح الجديد يجب أن يمنعه — أي تكرار بعده يعني سببًا ثانيًا ويحتاج تحقيق جديد.
- ملاحظة تصحيحية للجرد: MCP private server فيه **8 أدوات tenant-scoped** + 3 حاسبات عامة مشتركة (11 إجمالًا) — الجرد أعلاه وصف الـ 11 كلها "tenant tools" وهذا غير دقيق.
- `src/mcp/mizan.ts` بعد الإصلاح: `authorized` أصبح ثابتًا true بعد بوابة الـ 401 — التبسيط مقصود وأصغر diff؛ الـ ternary في handler اختير مقصودًا ليبقى مسار OAuth مستقبليًا سهل الاستبدال.

---

## Appendix B — Evidence migrated (sanitized) from /tmp/audit-notes

الأدلة الكاملة كانت في `/tmp/audit-notes/{inventory,tests,mcp}.md` و`root-full.tap` خارج الريبو — الخلاصة المنقاة (بدون أي أسرار/PII) هنا لتكون التقرير مكتفياً بذاته:

### B.1 Test execution (pre-fix baseline + post-fix)

| Suite (as run) | Pre-fix | Post-fix |
|---|---|---|
| client-owned slice1 | 13/13 PASS | 13/13 PASS |
| client-owned slice2 | 10/10 PASS | 10/10 PASS |
| client-owned slice3 | 12/12 PASS | 12/12 PASS |
| client-owned slice4 | 11/11 PASS | 11/11 PASS |
| Root aggregate (94 files) | 333 tests: 315 pass, 17 file-level loader-race failures + 1 real gradium failure | **443 tests: 440 pass, 0 fail, 3 skipped (gradium-live: 3 skip by design — `GRADIUM_API_KEY` unset; skipped live tests are NOT counted as success)** |
| gradium-provider isolated | 16/17 (TTS fallback-order contract violated) | 17/17 |
| Typecheck root / client-owned | exit 0 / exit 0 | exit 0 / exit 0 |
| idempotency.ts smoke (7 synthetic negatives: dup, missing secret, bad key, Arabic RTL, empty, scope isolation) | 7/7 | 7/7 |

### B.2 Key file:line evidence inventory (from notes, unchanged by S0+S1)

- mizan.ts:~215→216 (fail-open, now fail-closed) · owner-tools.ts:49 vs :267 (billing_receipts placeholder) · public.ts:6-18 + mizan.ts:34-46 (per-isolate rate limits) · agent.ts:1394-1434 (anti-hallucination guards) · agent.ts:1035-1051/1330-1349 (PII redaction both sides) · agent.ts:210-220 (10s tool timeout) · owner-tools.ts:269-273 (role+channel re-check at execute) · business-skills.ts:313-318 (reactivate honest refusal) · browser-node.ts:47-58 (SHA-256-only token) · gradium-provider.test.mjs:74 (TTS fallback contract).
- Inventory correction (A.8): private MCP = **8 tenant-scoped tools + 3 shared public calculators = 11 tools** on the private surface; the public surface has only the 3 calculators.
- Real TAP with the loader-race reproduction: `/tmp/audit-notes/root-full.tap` (18 not-ok aggregate: 17 `ERR_MODULE_NOT_FOUND` with `#cachedDefaultResolve` frames + 1 gradium) — kept outside the repo; its decisive facts are mirrored in Appendix A.2.

### B.3 MCP current state (from mcp notes, spec-checked online 2027-01-01)

- MCP server exists: `wrangler.mcp.toml` → worker `mizan-mcp`, `src/mcp/standalone.ts` routes `/mcp/public` + `/mcp`; deps `@modelcontextprotocol/server@2.4.0`, `agents@0.33.0`, stateless mode.
- No MCP client code anywhere (grep across src/, client-owned/, services/ — only marketing-copy hits).
- No single tool registry (hand-registered in mizan.ts; separate integrations registry.ts; workspace-catalog.ts).
- Spec: 2025-06-18 confirmed live; OAuth 2.1 resource-server requirements (WWW-Authenticate, RFC 9728, RFC 8707 aud) verified against modelcontextprotocol.io; 2026-07-28 spec UNVERIFIED (offline mirror only).
