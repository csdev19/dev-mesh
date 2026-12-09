/**
 * Run output is untrusted: a command, or anyone who can reach the control plane
 * and holds the key, chooses these bytes. It is only ever rendered as plain text
 * inside a `<pre>`; this module removes what would make even plain text
 * misleading (terminal escape sequences, cursor movement, bidirectional
 * overrides) before it reaches the screen.
 */

/** Longest output the viewer renders; the runner's tail is 16 KB, this is a hard stop. */
export const MAX_DISPLAY_CHARS = 32 * 1024;

// oxlint-disable no-control-regex
/** OSC: `ESC ] ... BEL` or `ESC ] ... ESC \`. Unterminated ones end at the line break. */
const OSC = /(?:\u001b\]|\u009d)[^\u0007\u001b\n]*(?:\u0007|\u001b\\)?/g;
/** DCS, SOS, PM, APC strings, same termination rules as OSC. */
const STRING_SEQUENCES = /(?:\u001b[PX^_]|[\u0090\u0098\u009e\u009f])[^\u001b\n]*(?:\u001b\\)?/g;
/** CSI: `ESC [` or the 8-bit `CSI`, parameter bytes, intermediate bytes, one final byte. */
const CSI = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g;
/** Any other two-character escape (`ESC c`, `ESC 7`, charset selection, ...). */
const SHORT_ESCAPES = /\u001b[ -/]*[0-~]?/g;
/** C0 and C1 controls except tab and line feed, and DEL. */
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// oxlint-enable no-control-regex
/** Bidirectional overrides and isolates (Trojan Source) plus zero-width characters. */
const INVISIBLE = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/**
 * Plain, printable text: line breaks normalised to `\n`, every escape sequence
 * and control character removed, invisible formatting characters removed.
 */
export function sanitizeRunOutput(text: string): string {
  const cleaned = text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u2028\u2029]/g, "\n")
    .replace(OSC, "")
    .replace(STRING_SEQUENCES, "")
    .replace(CSI, "")
    .replace(SHORT_ESCAPES, "")
    .replace(CONTROLS, "")
    .replace(INVISIBLE, "");
  return cleaned.length > MAX_DISPLAY_CHARS ? cleaned.slice(-MAX_DISPLAY_CHARS) : cleaned;
}

/** One printable line for labels (parameter values echoed from a run row), cut at `max`. */
export function sanitizeInline(text: string, max = 160): string {
  const line = sanitizeRunOutput(text).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** What the output drawer renders. `text` is already sanitised. */
export type RunOutputResult =
  | { readonly kind: "none" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "different_key" }
  | { readonly kind: "failed"; readonly message: string };

export const DIFFERENT_KEY_MESSAGE =
  "Encrypted with a different key version. This device does not hold that workspace key, for example after a rotation. Sync the key from an owner device.";
