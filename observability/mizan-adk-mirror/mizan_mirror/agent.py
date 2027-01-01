"""mizan_mirror — ADK agent that forwards every user message to the local
Mizan test harness (127.0.0.1:8788) via one tool: send_to_mizan.

Rules encoded in the instruction:
- Each user message is forwarded to Mizan exactly once through the tool.
- The agent NEVER answers from itself; it returns Mizan's reply verbatim.
- If the tool returns an error/timeout, it reports that verbatim instead.

The model here is a deterministic ScriptedModel (no external LLM, no API key):
turn 1 emits a single function_call to send_to_mizan, turn 2 echoes the tool
result verbatim. Swap `model=` for a real model name when a key is available.
"""

from __future__ import annotations

import json
import os
import time
import urllib.request

from google.adk.agents.llm_agent import LlmAgent
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.tools.function_tool import FunctionTool

MIZAN_BASE_URL = os.environ.get("MIZAN_MIRROR_URL", "http://127.0.0.1:8788")


def send_to_mizan(message: str, session_id: str = "adk-default") -> dict:
    """Forward one message to the local Mizan test harness and return its reply
    plus trace metadata. Never sends to production; the harness is local,
    in-memory, uses the built-in mock AI provider, and makes no Meta calls."""
    payload = json.dumps({"message": message, "session_id": session_id}).encode()
    req = urllib.request.Request(
        f"{MIZAN_BASE_URL}/send", data=payload,
        headers={"Content-Type": "application/json"}, method="POST",
    )
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read().decode())
        data["client_duration_ms"] = round((time.monotonic() - t0) * 1000)
        return data
    except Exception as e:  # connection refused, timeout, bad JSON …
        return {
            "reply": None, "trace_id": None, "status": "error",
            "duration_ms": round((time.monotonic() - t0) * 1000),
            "trace_events": None,
            "error": {"type": type(e).__name__, "message": str(e)[:200]},
        }


class ScriptedModel(BaseLlm):
    """Deterministic driver: one tool call, then echo the tool result verbatim."""

    model: str = "scripted-mirror"  # plain string attr — ADK pattern-matches on it

    async def generate_content_async(self, llm_request: LlmRequest, stream: bool = False):
        last = llm_request.contents[-1] if llm_request.contents else None
        if last is None:
            yield LlmResponse(content=None, partial=False)
            return
        # turn: after the tool result → echo Mizan's reply verbatim
        if any(p.function_response for p in last.parts or []):
            fr = next(p.function_response for p in last.parts if p.function_response)
            result = dict(fr.response or {})
            reply = result.get("reply")
            if result.get("status") == "ok" and reply:
                events = result.get("trace_events") or []
                lines = [f"رد ميزان (verbatim):\n{reply}",
                         f"trace_id: {result.get('trace_id')} | status: {result.get('status')} | duration_ms: {result.get('duration_ms')}"]
                lines.append("trace_events: " + json.dumps(events, ensure_ascii=False))
                text = "\n".join(lines)
            else:
                err = (result.get("error") or {})
                text = (f"ما فيش رد من ميزان. status: {result.get('status')} | "
                        f"trace_id: {result.get('trace_id')} | "
                        f"error: {err.get('type')}: {err.get('message')}")
            from google.genai import types as genai_types
            yield LlmResponse(content=genai_types.Content(role="model", parts=[genai_types.Part(text=text)]))
            return
        # turn: first pass → emit exactly one send_to_mizan call
        user_text = "".join(p.text or "" for p in last.parts or []) or "hello"
        from google.genai import types as genai_types
        call = genai_types.FunctionCall(name="send_to_mizan", args={"message": user_text, "session_id": "adk-mirror"})
        yield LlmResponse(content=genai_types.Content(role="model", parts=[genai_types.Part(function_call=call)]))


INSTRUCTION = """أنت مرآة ميزان (mizan_mirror).

القواعد الصارمة:
1. كل رسالة من المستخدم تتبعت لميزان مرة واحدة فقط عن طريق الأداة send_to_mizan.
2. لا تجب من عندك أبدًا — رجّع رد ميزان زي ما هو، بالحرف.
3. لو الأداة رجعت error أو timeout، بلّغ بالخطأ زي ما هو وما تخترعش رد.
4. في ردك، ضمّن trace_id وduration_ms وأحداث trace_events اللي رجعت من الأداة.
"""

root_agent = LlmAgent(
    name="mizan_mirror",
    model=ScriptedModel(),
    instruction=INSTRUCTION,
    description="Mirror agent: forwards messages to the local Mizan test harness and returns its reply and trace.",
    tools=[FunctionTool(send_to_mizan)],
)
