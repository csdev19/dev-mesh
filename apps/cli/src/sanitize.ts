import { neutralizeUnsafeText } from "@dev-mesh/domain/schemas";

/**
 * Terminal safety for strings that come from the control plane or from other
 * devices. Convex is untrusted: slugs, labels, device names, parameter names
 * and values, rejection messages and run output reach the terminal before (or
 * without) any signature check, so a hostile one must never be interpreted.
 *
 * Every dangerous character is replaced by a visible `\u{hex}` escape, never
 * dropped silently, so the reader can see that something was neutralised:
 *
 * - C0 controls (incl. ESC, BEL, CR, backspace), DEL;
 * - C1 controls (incl. U+009B CSI and U+009D OSC, which a terminal obeys as
 *   single-character escape introducers);
 * - bidirectional formatting controls (RLO and friends: `exe.gnp` shown as
 *   `png.exe`), U+061C, U+200E/F;
 * - Unicode line and paragraph separators.
 */

/** Single-line text (a label, a name, a log field): newlines and tabs are escaped too. */
export function sanitizeInline(text: string): string {
  return neutralizeUnsafeText(text);
}

/**
 * Multi-line text (run output, any printed line): newlines and tabs stay,
 * `\r\n` is normalised, everything else dangerous is escaped.
 */
export function sanitizeForTerminal(text: string): string {
  return neutralizeUnsafeText(text.replaceAll("\r\n", "\n"), true);
}

/** Wraps a logger so every line it prints is neutralised, whatever put text into it. */
export function sanitizingLogger<T extends { info(line: string): void; warn(line: string): void }>(
  log: T,
): T {
  return {
    ...log,
    info: (line: string) => log.info(sanitizeInline(line)),
    warn: (line: string) => log.warn(sanitizeInline(line)),
  };
}
