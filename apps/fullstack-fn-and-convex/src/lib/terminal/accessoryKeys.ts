/**
 * The mobile accessory bar: keys a phone keyboard lacks (Esc, Tab, Ctrl,
 * arrows) and the symbols that take two taps on it. All pure: the bar maps a
 * press to the bytes to send, and a sticky Ctrl turns the next character into a
 * control byte, whether it came from the bar or from the soft keyboard.
 */

export type ArrowDirection = "up" | "down" | "right" | "left";

export type AccessoryKey =
  | { readonly id: "esc" | "tab" | "ctrl"; readonly label: string; readonly aria: string }
  | {
      readonly id: `arrow-${ArrowDirection}`;
      readonly label: string;
      readonly aria: string;
      readonly direction: ArrowDirection;
    }
  | {
      readonly id: `char-${string}`;
      readonly label: string;
      readonly aria: string;
      readonly char: string;
    };

const CHAR_KEYS: readonly { char: string; aria: string }[] = [
  { char: "|", aria: "Pipe" },
  { char: "/", aria: "Slash" },
  { char: "~", aria: "Tilde" },
  { char: "-", aria: "Dash" },
];

/** In display order: Esc, Tab, Ctrl, arrows, then the quick symbols. */
export const ACCESSORY_KEYS: readonly AccessoryKey[] = [
  { id: "esc", label: "Esc", aria: "Escape" },
  { id: "tab", label: "Tab", aria: "Tab" },
  { id: "ctrl", label: "Ctrl", aria: "Control (sticky)" },
  { id: "arrow-left", label: "←", aria: "Arrow left", direction: "left" },
  { id: "arrow-down", label: "↓", aria: "Arrow down", direction: "down" },
  { id: "arrow-up", label: "↑", aria: "Arrow up", direction: "up" },
  { id: "arrow-right", label: "→", aria: "Arrow right", direction: "right" },
  ...CHAR_KEYS.map(
    ({ char, aria }): AccessoryKey => ({ id: `char-${char}`, label: char, aria, char }),
  ),
];

const ARROW_FINAL: Readonly<Record<ArrowDirection, string>> = {
  up: "A",
  down: "B",
  right: "C",
  left: "D",
};

/**
 * Escape sequence of an arrow. A full-screen program that asked for application
 * cursor keys (vim, less, tmux copy mode) gets `ESC O x`; a shell gets `ESC [ x`.
 */
export function arrowSequence(direction: ArrowDirection, applicationCursorKeys: boolean): string {
  return `\u001b${applicationCursorKeys ? "O" : "["}${ARROW_FINAL[direction]}`;
}

/**
 * The control byte for one character, as a terminal sends it: `c` and `C` give
 * 0x03, `[` gives ESC, `?` gives DEL, space gives NUL. `null` for a character
 * with no control form (digits, most punctuation), which is then sent as typed.
 */
export function controlChar(char: string): string | null {
  if (char.length !== 1) return null;
  const code = char.charCodeAt(0);
  if (code >= 0x61 && code <= 0x7a) return String.fromCharCode(code - 0x60);
  if (code >= 0x40 && code <= 0x5f) return String.fromCharCode(code - 0x40);
  if (char === " ") return "\u0000";
  if (char === "?") return "\u007f";
  return null;
}

export interface AccessoryState {
  /** Ctrl is armed: the next character becomes a control byte, then Ctrl disarms. */
  readonly ctrl: boolean;
}

export const INITIAL_ACCESSORY_STATE: AccessoryState = { ctrl: false };

export interface Pressed {
  readonly state: AccessoryState;
  /** Text to send to the host, or `null` when the press only changed state. */
  readonly send: string | null;
}

/** A tap on the bar. Ctrl toggles; every other key sends and consumes an armed Ctrl. */
export function pressAccessoryKey(
  state: AccessoryState,
  key: AccessoryKey,
  applicationCursorKeys = false,
): Pressed {
  if (key.id === "ctrl") return { state: { ctrl: !state.ctrl }, send: null };
  let send: string;
  if (key.id === "esc") send = "\u001b";
  else if (key.id === "tab") send = "\t";
  else if ("direction" in key) send = arrowSequence(key.direction, applicationCursorKeys);
  else if ("char" in key) {
    // Ctrl + a symbol key has a control byte for some symbols; others are sent as typed.
    send = state.ctrl ? (controlChar(key.char) ?? key.char) : key.char;
  } else send = "";
  // Ctrl + arrow/Esc/Tab has no distinct byte here and is sent as the plain key.
  return { state: { ctrl: false }, send };
}

/**
 * Input from the soft keyboard. An armed Ctrl turns a single typed character
 * into its control byte (Ctrl then `c` sends 0x03); longer input (a paste, an
 * IME composition) and characters without a control form pass through, and
 * disarm Ctrl either way.
 */
export function applyKeyboardInput(state: AccessoryState, data: string): Pressed {
  if (!state.ctrl) return { state, send: data };
  const control = controlChar(data);
  return { state: { ctrl: false }, send: control ?? data };
}
