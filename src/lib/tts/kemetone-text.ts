// KemeTone expects shaped Arabic text. Keep this transformation pure and
// idempotent so the eligibility gate and the HTTP body always see the same
// string, while transcripts and conversation history keep the original reply.
const BIDI_AND_ZERO_WIDTH = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu;
const TATWEEL = /\u0640+/gu;
const HARAKAT = "\\u064B-\\u0652\\u0670";
const SWAP_SHADDA = new RegExp(`([${HARAKAT}])(\u0651)`, "gu");
const DUPLICATE_MARK = new RegExp(`([${HARAKAT}])\\1+`, "gu");

export function shapeKemetoneText(text: string): string {
  let shaped = text.normalize("NFC").replace(BIDI_AND_ZERO_WIDTH, "").replace(TATWEEL, "");
  let previous = "";
  while (previous !== shaped) {
    previous = shaped;
    shaped = shaped.replace(SWAP_SHADDA, "$2$1");
  }
  return shaped.replace(DUPLICATE_MARK, "$1").replace(/\s+/gu, " ").trim();
}
