"""Compact Arabic diacritizer (ichkil 0.3.0, MIT) for KemeTone input."""
from __future__ import annotations

import re
import unicodedata
from pathlib import Path

import numpy as np
import onnxruntime as ort

MARKS = (
    "", "", "\u064E", "\u064F", "\u0650", "\u0652",
    "\u0651", "\u0651\u064E", "\u0651\u064F", "\u0651\u0650",
    "\u064B", "\u064C", "\u064D",
    "\u0651\u064B", "\u0651\u064C", "\u0651\u064D",
)
HARAKAT_RE = re.compile(r"[\u064B-\u065F\u0670]")
TATWEEL_RE = re.compile(r"\u0640+")
ZERO_WIDTH_RE = re.compile(r"[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]")
WHITESPACE_RE = re.compile(r"\s+")
VARIANT_MAP = str.maketrans({"\u0671": "\u0627", "\u06CC": "\u064A", "\u06A9": "\u0643", "\u06C1": "\u0647"})


def is_arabic_letter(ch: str) -> bool:
    code = ord(ch)
    return 0x0621 <= code <= 0x063A or 0x0641 <= code <= 0x064A


def has_tashkeel(text: str) -> bool:
    letters = len(re.sub(r"[^\u0621-\u064A]", "", text)) or 1
    return len(HARAKAT_RE.findall(text)) / letters > 0.15


def normalize_bare(text: str) -> str:
    text = unicodedata.normalize("NFC", text).translate(VARIANT_MAP)
    text = ZERO_WIDTH_RE.sub("", text)
    text = WHITESPACE_RE.sub(" ", text).strip()
    text = HARAKAT_RE.sub("", text)
    return TATWEEL_RE.sub("", text)


def split_long(text: str, limit: int = 1000) -> list[str]:
    if len(text) <= limit:
        return [text]
    parts = re.split(r"(?<=[.!?؟،؛])\s*", text)
    out: list[str] = []
    buf = ""
    for part in parts:
        part = part.strip()
        if not part:
            continue
        if len(part) > limit:
            if buf:
                out.append(buf)
                buf = ""
            while len(part) > limit:
                cut = part.rfind(" ", 0, limit)
                if cut < limit // 2:
                    cut = limit
                out.append(part[:cut].strip())
                part = part[cut:].strip()
            if part:
                out.append(part)
        elif buf and len(buf) + 1 + len(part) <= limit:
            buf += " " + part
        else:
            if buf:
                out.append(buf)
            buf = part
    if buf:
        out.append(buf)
    return out or [text]


class IchkilDiacritizer:
    def __init__(self, model_dir: str | Path, threads: int = 1):
        model_dir = Path(model_dir)
        import json

        self.config = json.loads((model_dir / "config.json").read_text(encoding="utf-8"))
        self.sym2id: dict[str, int] = self.config["sym2id"]
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, threads)
        opts.inter_op_num_threads = 1
        self.session = ort.InferenceSession(
            str(model_dir / "model.onnx"), opts, providers=["CPUExecutionProvider"]
        )

    def _apply_labels(self, bare: str, labels: list[int]) -> str:
        out: list[str] = []
        for ch, label in zip(bare, labels):
            if is_arabic_letter(ch) and 0 <= label < len(MARKS):
                out.append(ch + MARKS[label])
            else:
                out.append(ch)
        return "".join(out)

    def _diacritize_bare(self, bare: str) -> str:
        if not bare.strip():
            return bare
        ids = np.array([[self.sym2id.get(ch, 1) for ch in bare]], dtype=np.int64)
        logits = self.session.run(None, {"input_ids": ids})[0][0]
        labels = np.argmax(logits, axis=-1).tolist()
        return self._apply_labels(bare, labels)

    def __call__(self, text: str) -> str:
        if not text.strip() or has_tashkeel(text):
            return text
        bare = normalize_bare(text)
        return " ".join(self._diacritize_bare(part) for part in split_long(bare))
