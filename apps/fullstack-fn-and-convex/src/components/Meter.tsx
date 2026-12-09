import * as stylex from "@stylexjs/stylex";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import { clampPct, meterLevel, type MeterLevel } from "@/lib/views/nodes";

const styles = stylex.create({
  row: {
    display: "grid",
    gridTemplateColumns: "2.5rem 1fr 2.75rem",
    alignItems: "center",
    gap: tokens.space2,
    fontSize: tokens.fontSizeMicro,
    lineHeight: tokens.lineHeightMicro,
  },
  label: { color: "var(--muted-foreground)", textTransform: "uppercase", letterSpacing: "0.04em" },
  track: {
    height: "6px",
    borderRadius: "3px",
    overflow: "hidden",
    backgroundColor: "var(--muted)",
  },
  fill: {
    height: "100%",
    borderRadius: "3px",
    transitionProperty: "width",
    transitionDuration: "300ms",
  },
  ok: { backgroundColor: "oklch(72% 0.17 150)" },
  warn: { backgroundColor: "oklch(80% 0.15 80)" },
  high: { backgroundColor: "var(--destructive)" },
  value: { textAlign: "right", fontVariantNumeric: "tabular-nums", color: "var(--foreground)" },
  dim: { opacity: 0.45 },
});

const LEVEL: Record<MeterLevel, stylex.StyleXStyles> = {
  ok: styles.ok,
  warn: styles.warn,
  high: styles.high,
};

/** One horizontal usage bar: CPU, RAM or GPU. */
export function Meter({
  label,
  pct,
  dim = false,
}: {
  readonly label: string;
  /** `null` renders an empty bar with a dash, for a metric the host does not report. */
  readonly pct: number | null;
  readonly dim?: boolean;
}) {
  const value = pct === null ? 0 : clampPct(pct);
  return (
    <div {...stylex.props(styles.row, dim && styles.dim)}>
      <span {...stylex.props(styles.label)}>{label}</span>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct === null ? undefined : Math.round(value)}
        {...stylex.props(styles.track)}
      >
        <div
          {...stylex.props(styles.fill, LEVEL[meterLevel(value)])}
          style={{ width: `${value}%` }}
        />
      </div>
      <span {...stylex.props(styles.value)}>{pct === null ? "-" : `${Math.round(value)}%`}</span>
    </div>
  );
}
