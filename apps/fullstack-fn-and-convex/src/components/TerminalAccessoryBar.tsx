import * as stylex from "@stylexjs/stylex";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import { ACCESSORY_KEYS, type AccessoryKey } from "@/lib/terminal/accessoryKeys";

const styles = stylex.create({
  bar: {
    display: "flex",
    gap: tokens.space1,
    overflowX: "auto",
    padding: tokens.space1,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: "var(--border)",
    backgroundColor: "var(--background)",
    flexShrink: 0,
  },
  key: {
    flexShrink: 0,
    minWidth: "2.75rem",
    minHeight: "2.75rem",
    paddingInline: tokens.space3,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--border)",
    borderRadius: tokens.radiusControl,
    backgroundColor: "var(--card)",
    color: "var(--foreground)",
    fontFamily: tokens.fontMono,
    fontSize: tokens.fontSizeBody,
    cursor: "pointer",
    touchAction: "manipulation",
  },
  armed: {
    backgroundColor: "var(--primary)",
    color: "var(--primary-foreground)",
    borderColor: "var(--primary)",
  },
});

export interface TerminalAccessoryBarProps {
  /** Sticky Ctrl is armed. */
  readonly ctrl: boolean;
  readonly disabled?: boolean;
  readonly onKey: (key: AccessoryKey) => void;
  readonly onPaste: () => void;
}

/**
 * Keys a phone keyboard lacks. Buttons swallow `pointerdown`/`mousedown` so
 * tapping one never blurs the terminal and closes the soft keyboard.
 */
export function TerminalAccessoryBar({
  ctrl,
  disabled = false,
  onKey,
  onPaste,
}: TerminalAccessoryBarProps) {
  const keepFocus = (event: { preventDefault: () => void }) => event.preventDefault();
  return (
    <div role="toolbar" aria-label="Terminal keys" {...stylex.props(styles.bar)}>
      {ACCESSORY_KEYS.map((key) => {
        const isCtrl = key.id === "ctrl";
        return (
          <button
            key={key.id}
            type="button"
            aria-label={key.aria}
            aria-pressed={isCtrl ? ctrl : undefined}
            disabled={disabled}
            onPointerDown={keepFocus}
            onMouseDown={keepFocus}
            onClick={() => onKey(key)}
            {...stylex.props(styles.key, isCtrl && ctrl && styles.armed)}
          >
            {key.label}
          </button>
        );
      })}
      <button
        type="button"
        aria-label="Paste from clipboard"
        disabled={disabled}
        onPointerDown={keepFocus}
        onMouseDown={keepFocus}
        onClick={onPaste}
        {...stylex.props(styles.key)}
      >
        Paste
      </button>
    </div>
  );
}
