# OpenRouter free models - verified 2026-12-13

Probed with the workspace key against `POST /api/v1/chat/completions` (real
requests, not just the catalog).

| Model | Result | Latency | Notes |
| --- | --- | --- | --- |
| `nvidia/nemotron-3.5-lightning:free` | works | ~2.0-2.5 s | Correct Egyptian Arabic; emitted a valid `book_appointment` tool call. **Selected.** |
| `scaledown/toolcall:free` | works | ~1.3-2.6 s | Fastest; good tool calls; less natural Arabic. |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | works | ~8.4 s | Reasoning model: slow for voice. |
| `google/gemma-4-26b-a4b-it:free` | 429 | - | Rate-limited upstream (Google AI Studio shared pool); was the old default. |
| `liquid/lfm-3-1.7b:free` | 429 | - | Rate-limited at test time. |
| `openrouter/free` | works | fast | Auto-router; no content in the probe. |
| `meta/muse-ember-1.1:free` | provider error | - | Not usable at test time. |

Notes:
- Free reasoning models spend tokens on hidden reasoning first: give them a
  realistic `max_tokens` (hundreds), not 16, or the reply is cut at
  `finish_reason: length` with empty content.
- Free models are shared-pool and rate limited (`429`), and may be withdrawn;
  re-check before relying on one. Upstream `429` is retried by Voice's LLM
  fallback path.
- OpenRouter is only used when `VOICE_LLM_PROVIDER` selects it (`openrouter`,
  or `auto` with a key); otherwise Workers AI is primary.
