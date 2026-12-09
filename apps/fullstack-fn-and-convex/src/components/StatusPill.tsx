import * as stylex from "@stylexjs/stylex";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import type { RunTone } from "@/lib/views/actions";

const styles = stylex.create({
  pill: {
    display: "inline-flex",
    alignItems: "center",
    gap: tokens.space1,
    paddingInline: tokens.space2,
    minHeight: "1.25rem",
    borderRadius: tokens.radiusPill,
    fontSize: tokens.fontSizeCaption,
    fontFamily: tokens.fontMono,
    color: "var(--foreground)",
    whiteSpace: "nowrap",
  },
  dot: { width: "6px", height: "6px", borderRadius: "50%", flexShrink: 0 },
  neutral: { backgroundColor: "var(--muted)" },
  neutralDot: { backgroundColor: "var(--muted-foreground)" },
  active: { backgroundColor: "color-mix(in oklab, oklch(65% 0.15 250) 22%, transparent)" },
  activeDot: { backgroundColor: "oklch(65% 0.15 250)" },
  success: { backgroundColor: "color-mix(in oklab, oklch(72% 0.17 150) 22%, transparent)" },
  successDot: { backgroundColor: "oklch(72% 0.17 150)" },
  warning: { backgroundColor: "color-mix(in oklab, oklch(78% 0.15 80) 26%, transparent)" },
  warningDot: { backgroundColor: "oklch(78% 0.15 80)" },
  danger: { backgroundColor: "color-mix(in oklab, var(--destructive) 18%, transparent)" },
  dangerDot: { backgroundColor: "var(--destructive)" },
});

const BACKGROUND: Record<RunTone, stylex.StyleXStyles> = {
  neutral: styles.neutral,
  active: styles.active,
  success: styles.success,
  warning: styles.warning,
  danger: styles.danger,
};
const DOT: Record<RunTone, stylex.StyleXStyles> = {
  neutral: styles.neutralDot,
  active: styles.activeDot,
  success: styles.successDot,
  warning: styles.warningDot,
  danger: styles.dangerDot,
};

/** A status as colour plus a word, so colour is never the only signal. */
export function StatusPill({ tone, label }: { readonly tone: RunTone; readonly label: string }) {
  return (
    <span data-tone={tone} {...stylex.props(styles.pill, BACKGROUND[tone])}>
      <span aria-hidden {...stylex.props(styles.dot, DOT[tone])} />
      {label}
    </span>
  );
}
