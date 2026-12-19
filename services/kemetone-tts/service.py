"""KemeTone Egyptian Arabic TTS over ONNX Runtime int8.

Compatibility contract used by the Mizan Cloudflare Worker:

  GET  /health  -> readiness JSON
  POST /v1/tts  -> Bearer-protected JSON {"text": "...", "stream": true}
                   streamed raw PCM s16le, mono, 24 kHz
"""
from __future__ import annotations

import hmac
import json
import logging
import os
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
VENDOR_DIR = APP_DIR / "vendor"
if VENDOR_DIR.is_dir():
    sys.path.insert(0, str(VENDOR_DIR))

log = logging.getLogger("kemetone")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

REVISION = os.getenv("KEMETONE_REVISION", "kemetone-onnx-int8-v1")
MODEL_DIR = Path(os.getenv("KEMETONE_DIR", str(APP_DIR / "models")))
DIACRITIZER_DIR = MODEL_DIR / "diacritizer"
TOKEN = (os.getenv("TTS_API_KEY") or os.getenv("KEMETONE_TOKEN") or "").strip()
THREADS = max(1, int(os.getenv("KEMETONE_THREADS", "1")))
DIACRITIZE_ENABLED = os.getenv("KEMETONE_DIACRITIZE", "1") not in ("0", "false", "False", "")
MAX_TEXT_CHARS = 1200
MAX_IPA = 480
VOICE_ROW_MAX = 509
SR = 24000
CROSSFADE_MS = int(os.getenv("KEMETONE_CROSSFADE_MS", "40"))
CHUNK_LIMIT = int(os.getenv("KEMETONE_CHUNK_CHARS", "80"))

state: dict[str, object] = {"ready": False, "state": "warming", "error": None, "load_s": None}
_boot_lock = threading.Lock()
_synth_lock = threading.Lock()
_ENC = _HEAD = _GEN = None
_VOICE = None
_VOCAB: dict[str, int] = {}
_G2P = None
_DIAC = None


def _sanitize(text: str) -> str:
    text = text.replace("\u0640", "")
    text = re.sub(r"[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]", "", text)
    return re.sub(r"\s+", " ", text).strip()


SENT_SPLIT = re.compile(r"(?<=[.!?؟،؛])\s*")


def split_chunks(text: str, limit: int = CHUNK_LIMIT) -> list[str]:
    text = re.sub(r"\s+", " ", text).strip()
    if not text:
        return []
    out: list[str] = []
    buf = ""
    for part in SENT_SPLIT.split(text):
        part = part.strip()
        if not part:
            continue
        while len(part) > limit:
            cut = part.rfind(" ", 0, limit)
            if cut < limit // 2:
                cut = limit
            out.append(part[:cut].strip())
            part = part[cut:].strip()
        if not part:
            continue
        if buf and len(buf) + 1 + len(part) <= limit:
            buf += " " + part
        else:
            if buf:
                out.append(buf)
            buf = part
    if buf:
        out.append(buf)
    return out or [text]


def _has_tashkeel(text: str) -> bool:
    letters = len(re.sub(r"[^\u0621-\u064A]", "", text)) or 1
    return len(re.findall(r"[\u064B-\u0652\u0670]", text)) / letters > 0.15


def _diacritize(text: str) -> str:
    if _DIAC is None or _has_tashkeel(text):
        return text
    try:
        with _synth_lock:
            return _DIAC(text)
    except Exception:
        log.warning("diacritizer failed; using bare text", exc_info=True)
        return text


def _boot() -> None:
    global _ENC, _HEAD, _GEN, _VOICE, _VOCAB, _G2P, _DIAC
    started = time.time()
    try:
        import numpy as np
        import onnxruntime as ort
        from diacritizer import IchkilDiacritizer
        from kemetone import EgyptianG2P

        config = json.loads((MODEL_DIR / "config.json").read_text(encoding="utf-8"))
        vocab = {str(k): int(v) for k, v in config["vocab"].items()}

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = THREADS
        opts.inter_op_num_threads = 1
        if os.getenv("KEMETONE_MEMPATTERN", "1") == "0":
            opts.enable_mem_pattern = False
        if os.getenv("KEMETONE_ARENA", "1") == "0":
            opts.enable_cpu_mem_arena = False
        try:
            from onnxruntime.capi.onnxruntime_pybind11_state import ArenaExtendStrategy
            opts.arena_extend_strategy = ArenaExtendStrategy.kSameAsRequested
        except Exception:
            pass

        enc = ort.InferenceSession(str(MODEL_DIR / "encoder_qdq.onnx"), opts, providers=["CPUExecutionProvider"])
        head = ort.InferenceSession(str(MODEL_DIR / "dec_head_q.onnx"), opts, providers=["CPUExecutionProvider"])
        gen = ort.InferenceSession(str(MODEL_DIR / "dec_gen_q.onnx"), opts, providers=["CPUExecutionProvider"])
        voice = np.load(MODEL_DIR / "voice.npy")
        g2p = EgyptianG2P()

        diac = None
        if DIACRITIZE_ENABLED and (DIACRITIZER_DIR / "model.onnx").is_file():
            diac = IchkilDiacritizer(DIACRITIZER_DIR, THREADS)

        _ENC, _HEAD, _GEN, _VOICE, _VOCAB, _G2P, _DIAC = enc, head, gen, voice, vocab, g2p, diac

        # Warm up every graph so the first live request is not the slow one.
        ipa = g2p("أَهْلًا بِكَ")
        _speak_ipa(ipa)
        state.update(
            ready=True,
            state="ready",
            error=None,
            load_s=round(time.time() - started, 2),
            encoder_mb=round((MODEL_DIR / "encoder_qdq.onnx").stat().st_size / 1e6, 1),
            decoder_mb=round(
                ((MODEL_DIR / "dec_head_q.onnx").stat().st_size + (MODEL_DIR / "dec_gen_q.onnx").stat().st_size) / 1e6,
                1,
            ),
            diacritizer="ichkil" if diac else "none",
        )
        log.info("ready in %.2fs (diacritizer=%s)", state["load_s"], state["diacritizer"])
    except Exception as exc:
        state.update(ready=False, state="error", error=f"{type(exc).__name__}: {exc}")
        log.exception("boot failed")


def _speak_ipa(ipa: str):
    import numpy as np

    if not ipa.strip():
        return np.zeros(0, dtype=np.float32)
    ids = np.array([[0] + [_VOCAB[p] for p in ipa if p in _VOCAB] + [0]], dtype=np.int64)
    if ids.shape[1] <= 2:
        return np.zeros(0, dtype=np.float32)
    row = min(len(ipa) - 1, VOICE_ROW_MAX)
    ref = _VOICE[row].reshape(1, 256).astype(np.float32)
    asr, f0, n, _ = _ENC.run(None, {"input_ids": ids, "ref_s": ref})
    x, f0c = _HEAD.run(None, {"asr": asr, "F0": f0, "N": n, "s": ref[:, :128]})
    del asr, f0, n
    audio = _GEN.run(None, {"x": x, "s": ref[:, :128], "F0": f0c})[0]
    return np.asarray(audio, dtype=np.float32).reshape(-1)


def _join(pieces: list, fade: int):
    import numpy as np

    if len(pieces) == 1 or fade <= 0:
        return np.concatenate(pieces)
    out = pieces[0]
    for nxt in pieces[1:]:
        n = min(fade, len(out), len(nxt))
        if n <= 1:
            out = np.concatenate([out, nxt])
            continue
        ramp = np.linspace(0.0, 1.0, n, dtype=np.float32)
        mixed = out[-n:] * (1 - ramp) + nxt[:n] * ramp
        out = np.concatenate([out[:-n], mixed, nxt[n:]])
    return out


def _pcm_bytes(audio) -> bytes:
    import numpy as np

    if len(audio) == 0:
        return b""
    pcm = np.clip(audio, -1.0, 1.0)
    return (pcm * 32767.0).astype("<i2").tobytes()


def _synthesize_chunk(chunk: str):
    import numpy as np

    spoken = _diacritize(chunk)
    with _synth_lock:
        ipa = _G2P(spoken)
        pieces = []
        while len(ipa) > MAX_IPA:
            head, ipa = ipa[:MAX_IPA], ipa[MAX_IPA:]
            piece = _speak_ipa(head)
            if len(piece):
                pieces.append(piece)
        if ipa.strip():
            piece = _speak_ipa(ipa)
            if len(piece):
                pieces.append(piece)
    if not pieces:
        return np.zeros(0, dtype=np.float32)
    fade = int(CROSSFADE_MS * SR / 1000)
    return _join([p.reshape(-1) for p in pieces], fade)


def stream_audio(text: str):
    """Yield raw PCM16 bytes, synthesizing one sentence-sized chunk at a time."""
    import numpy as np

    fade = int(CROSSFADE_MS * SR / 1000)
    pending = None
    for chunk in split_chunks(_sanitize(text)):
        if not chunk:
            continue
        audio = _synthesize_chunk(chunk)
        if len(audio) == 0:
            continue
        if pending is None:
            if fade > 0 and len(audio) > fade:
                data = _pcm_bytes(audio[:-fade])
                pending = audio[-fade:]
            else:
                data = _pcm_bytes(audio)
                pending = np.zeros(0, dtype=np.float32)
        else:
            n = min(fade, len(pending), len(audio)) if fade > 0 else 0
            if n > 1:
                ramp = np.linspace(0.0, 1.0, n, dtype=np.float32)
                mixed = pending[-n:] * (1 - ramp) + audio[:n] * ramp
            else:
                mixed = np.zeros(0, dtype=np.float32)
            out = np.concatenate([pending[:-n] if n else pending, mixed, audio[n:]])
            if fade > 0 and len(out) > fade:
                data = _pcm_bytes(out[:-fade])
                pending = out[-fade:]
            else:
                data = _pcm_bytes(out)
                pending = np.zeros(0, dtype=np.float32)
        if data:
            yield data
    if pending is not None and len(pending):
        data = _pcm_bytes(pending)
        if data:
            yield data
    tail = np.zeros(int(0.10 * SR), dtype=np.int16).tobytes()
    yield tail


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "KemeToneONNX/1.0"

    def log_message(self, fmt, *args):
        log.info("%s %s", self.address_string(), fmt % args)

    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/health":
            self._json(200, {
                "ready": state["ready"],
                "state": state["state"],
                "error": state["error"],
                "sample_rate": SR,
                "format": "pcm_s16le",
                "revision": REVISION,
                "load_s": state.get("load_s"),
                "diacritizer": state.get("diacritizer", "none"),
            })
            return
        if path == "/debug/text" and os.getenv("KEMETONE_DEBUG") == "1":
            if not self._authorized():
                self._json(401, {"detail": "Unauthorized"})
                return
            if not state["ready"]:
                self._json(503, {"detail": "Model loading"})
                return
            from urllib.parse import parse_qs, urlsplit
            raw = (parse_qs(urlsplit(self.path).query).get("text") or [""])[0]
            clean = _sanitize(raw)
            spoken = _diacritize(clean)
            with _synth_lock:
                phones = _G2P(spoken) if _G2P else ""
            self._json(200, {"clean": clean, "spoken": spoken, "phonemes": phones})
            return
        self._json(404, {"detail": "Not Found"})

    def _authorized(self) -> bool:
        if not TOKEN:
            return False
        header = self.headers.get("Authorization", "")
        expected = "Bearer " + TOKEN
        return hmac.compare_digest(header.encode("utf-8"), expected.encode("utf-8"))

    def _read_body(self, limit: int = 65536) -> bytes:
        te = (self.headers.get("Transfer-Encoding") or "").lower()
        if "chunked" in te:
            data = bytearray()
            while True:
                line = self.rfile.readline(1024)
                if not line:
                    break
                size = int(line.split(b";", 1)[0].strip() or b"0", 16)
                if size == 0:
                    while True:
                        trailer = self.rfile.readline(1024)
                        if not trailer or trailer in (b"\r\n", b"\n"):
                            break
                    break
                if len(data) + size > limit:
                    raise OverflowError("body too large")
                data.extend(self.rfile.read(size))
                self.rfile.read(2)
            return bytes(data)
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            raise ValueError("missing content length")
        if length > limit:
            raise OverflowError("body too large")
        return self.rfile.read(length)

    def do_POST(self):
        if self.path.split("?", 1)[0] != "/v1/tts":
            self._json(404, {"detail": "Not Found"})
            return
        if not self._authorized():
            self._json(401, {"detail": "Unauthorized"})
            return
        try:
            raw = self._read_body()
        except OverflowError:
            self._json(413, {"detail": "Invalid request size"})
            return
        except Exception:
            self._json(400, {"detail": "Invalid request size"})
            return
        try:
            payload = json.loads(raw or b"{}")
            text = payload.get("text")
        except Exception:
            self._json(400, {"detail": "Invalid JSON"})
            return
        if not isinstance(text, str) or not text.strip():
            self._json(400, {"detail": "Empty text"})
            return
        text = _sanitize(text)
        if len(text) > MAX_TEXT_CHARS:
            self._json(413, {"detail": "Text too long"})
            return
        if not state["ready"]:
            self._json(503, {"detail": "Model loading", "state": state["state"]})
            return

        started = time.time()
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("X-Audio-Sample-Rate", str(SR))
        self.send_header("X-Audio-Channels", "1")
        self.send_header("X-Audio-Format", "pcm_s16le")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        bytes_sent = 0
        try:
            for data in stream_audio(text):
                if not data:
                    continue
                self.wfile.write(f"{len(data):X}\r\n".encode("ascii"))
                self.wfile.write(data)
                self.wfile.write(b"\r\n")
                self.wfile.flush()
                bytes_sent += len(data)
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
            log.info("tts chars=%d bytes=%d total=%.2fs", len(text), bytes_sent, time.time() - started)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
            log.info("client disconnected chars=%d bytes=%d", len(text), bytes_sent)
        except Exception:
            self.close_connection = True
            log.exception("synthesis failed after %d bytes", bytes_sent)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main() -> None:
    threading.Thread(target=_boot, name="kemetone-boot", daemon=True).start()
    port = int(os.getenv("X_ZOHO_CATALYST_LISTEN_PORT") or os.getenv("PORT") or "9000")
    server = Server(("0.0.0.0", port), Handler)
    log.info("listening on %s", port)
    server.serve_forever()


if __name__ == "__main__":
    main()
