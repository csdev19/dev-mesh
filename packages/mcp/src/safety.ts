import { neutralizeUnsafeText } from "@dev-mesh/domain/schemas";
import type { LocalCredentials } from "@dev-mesh/domain/schemas";

/** Hard cap of one tool result. */
export const MAX_TOOL_OUTPUT_BYTES = 16 * 1024;
export const MAX_INBOX_LIST_LIMIT = 50;
/** Per-field caps so one item cannot starve the rest of a list. */
export const MAX_ITEM_TEXT_CHARS = 1_500;
export const MAX_FIELD_CHARS = 200;

/** ANSI escape sequences: CSI (`ESC [ ...`), OSC (`ESC ] ... BEL|ST`) and two-byte escapes. */
const ANSI_PATTERN =
  // oxlint-disable-next-line no-control-regex
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]/g;

/** Removes terminal escape sequences (cursor moves, screen clears, title or hyperlink writes). */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/**
 * Single-line text from the control plane or another device (names, slugs,
 * titles, error messages): every control, line-break and bidi character becomes
 * a visible `\u{hex}` escape, then the text is capped.
 */
export function sanitizeInline(text: string, maxChars = MAX_FIELD_CHARS): string {
  const clean = neutralizeUnsafeText(stripAnsi(text));
  return clean.length > maxChars ? `${clean.slice(0, maxChars)}...` : clean;
}

/** Multi-line text (inbox body, run output): newlines and tabs stay, the rest is escaped. */
export function sanitizeMultiline(text: string, maxChars: number): string {
  const clean = neutralizeUnsafeText(stripAnsi(text).replaceAll("\r\n", "\n"), true);
  return clean.length > maxChars ? `${clean.slice(0, maxChars)}\n...[truncated]` : clean;
}

/** The values that must never leave this process, wherever they came from. */
export function secretValuesOf(credentials: LocalCredentials): string[] {
  return [
    credentials.deviceToken,
    credentials.workspaceKey,
    credentials.signPrivateKey,
    credentials.exchangePrivateKey,
  ].filter((value): value is string => value !== undefined && value.length >= 8);
}

/** Last line of defence: replaces any exact credential value in the final text. */
export function redactCredentials(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join("[redacted]");
  return out;
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}
