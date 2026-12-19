This service packages third-party model and runtime assets:

- KemeTone G2P/lexicons and ONNX int8 weights: Rabe3/kemetone (Apache-2.0),
  converted to int8 ONNX by ramy-ai-voice-7k3q/kemetone-onnx.
- ichkil Arabic diacritizer: ichkil/ichkil (MIT), pinned model revision
  1edfe053344e3829724602420368de57ea07942c.
- espeak-ng through espeakng-loader (GPL-3.0; see the wheel's license).
- ONNX Runtime and NumPy are used under their respective licenses.
