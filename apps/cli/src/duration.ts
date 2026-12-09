const UNIT_MS: Readonly<Record<string, number>> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** Server-side ceiling for an item lifetime (30 days). */
export const MAX_TTL_MS = 30 * 86_400_000;

/**
 * Parses `30s`, `2m`, `1h`, `7d` (or a bare number of seconds) into
 * milliseconds. Returns `null` for anything else, zero, or over 30 days.
 */
export function parseDuration(text: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*([smhd]?)$/i.exec(text.trim());
  if (!match) return null;
  const unit = UNIT_MS[(match[2] || "s").toLowerCase()] as number;
  const ms = Math.round(Number(match[1]) * unit);
  return ms > 0 && ms <= MAX_TTL_MS ? ms : null;
}

/** `90000` -> `1m 30s`; used for expiry messages. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${String(total)}s`;
  const units: [string, number][] = [
    ["d", 86_400],
    ["h", 3_600],
    ["m", 60],
    ["s", 1],
  ];
  const parts: string[] = [];
  let rest = total;
  for (const [name, size] of units) {
    const count = Math.floor(rest / size);
    rest -= count * size;
    if (count > 0) parts.push(`${String(count)}${name}`);
    if (parts.length === 2) break;
  }
  return parts.join(" ");
}
