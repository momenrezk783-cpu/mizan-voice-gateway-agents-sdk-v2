"""Minimal espeak-ng phonemizer for the KemeTone front-end.

Uses the espeakng-loader wheel (which bundles libespeak-ng and its data) through
ctypes, with the same IPA/tie/punctuation behaviour the KemeTone G2P was built
against. Kept small on purpose so the managed AppSail image does not need to
vendor the full phonemizer/segments dependency tree.
"""
from __future__ import annotations

import ctypes
import re

import espeakng_loader

_PUNCT_RE = re.compile(r"(\s*[;:,.!?¡¿—…\"«»“”(){}[\]\-]+\s*)")
_PUNCT_ONLY_RE = re.compile(r"^[;:,.!?¡¿—…\"«»“”(){}[\]\-\s]+$")
_E2M = (
    ("a^ɪ", "I"), ("a^ʊ", "W"), ("d^z", "ʣ"), ("d^ʒ", "ʤ"),
    ("e^ɪ", "A"), ("o^ʊ", "O"), ("ə^ʊ", "Q"), ("s^s", "S"),
    ("t^s", "ʦ"), ("t^ʃ", "ʧ"), ("ɔ^ɪ", "Y"),
)


class EspeakG2P:
    def __init__(self, language: str = "ar"):
        self.language = language
        self._lib = ctypes.cdll.LoadLibrary(espeakng_loader.get_library_path())
        self._lib.espeak_Initialize.argtypes = [
            ctypes.c_int, ctypes.c_int, ctypes.c_char_p, ctypes.c_int,
        ]
        self._lib.espeak_Initialize.restype = ctypes.c_int
        data_path = espeakng_loader.get_data_path().encode("utf-8")
        if self._lib.espeak_Initialize(0x02, 0, data_path, 0) <= 0:
            raise RuntimeError("failed to initialize espeak-ng")
        self._lib.espeak_SetVoiceByName.argtypes = [ctypes.c_char_p]
        self._lib.espeak_SetVoiceByName.restype = ctypes.c_int
        if self._lib.espeak_SetVoiceByName(language.encode("ascii")) != 0:
            raise RuntimeError(f"failed to load espeak voice {language!r}")
        self._lib.espeak_TextToPhonemes.argtypes = [
            ctypes.POINTER(ctypes.c_char_p), ctypes.c_int, ctypes.c_int,
        ]
        self._lib.espeak_TextToPhonemes.restype = ctypes.c_char_p
        # IPA + tie character '^' as the phoneme separator (espeak >= 1.49).
        self._phonemes_mode = 0x02 | (0x01 << 7) | (ord("^") << 8)

    def _raw(self, text: str) -> str:
        if not text.strip():
            return ""
        ptr = ctypes.pointer(ctypes.c_char_p(text.encode("utf-8")))
        parts: list[str] = []
        while ptr.contents.value is not None:
            got = self._lib.espeak_TextToPhonemes(ptr, 1, self._phonemes_mode)
            if got:
                parts.append(got.decode("utf-8"))
        raw = " ".join(parts).strip().replace("\n", " ").replace("  ", " ")
        raw = re.sub(r"_+", "_", raw)
        raw = re.sub(r"_ ", " ", raw)
        return raw

    def _clean(self, raw: str) -> str:
        for old, new in _E2M:
            raw = raw.replace(old, new)
        return raw.replace("^", "").replace("-", "")

    def phonemize(self, text: str) -> tuple[str, None]:
        if not text:
            return "", None
        tokens = _PUNCT_RE.split(text)
        out: list[str] = []
        for token in tokens:
            if not token:
                continue
            if _PUNCT_ONLY_RE.match(token):
                out.append(token)
                continue
            raw = self._raw(token)
            if raw:
                out.append(self._clean(raw))
        return " ".join(out), None

    __call__ = phonemize
