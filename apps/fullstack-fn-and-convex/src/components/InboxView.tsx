import type { ReactNode } from "react";
import * as stylex from "@stylexjs/stylex";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import { Alert, AlertDescription, AlertTitle } from "@dev-mesh/web-ui";
import { filterOptions, filterRows, type InboxFilter, type InboxRow } from "@/lib/views/inbox";
import { InboxItemCard, type InboxItemHandlers } from "./InboxItemCard";

const styles = stylex.create({
  page: { display: "flex", flexDirection: "column", gap: tokens.space3 },
  title: {
    margin: 0,
    fontSize: tokens.fontSizeTitle2,
    lineHeight: tokens.lineHeightTitle2,
    fontWeight: tokens.fontWeightSemibold,
  },
  filters: { display: "flex", flexWrap: "wrap", gap: tokens.space2 },
  pill: {
    minHeight: "2rem",
    paddingInline: tokens.space3,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--border)",
    borderRadius: tokens.radiusPill,
    backgroundColor: "transparent",
    color: "var(--muted-foreground)",
    fontSize: tokens.fontSizeCaption,
    cursor: "pointer",
  },
  pillActive: {
    backgroundColor: "var(--primary)",
    borderColor: "var(--primary)",
    color: "var(--primary-foreground)",
  },
  list: { display: "flex", flexDirection: "column", gap: tokens.space3 },
  muted: { margin: 0, fontSize: tokens.fontSizeBodySm, color: "var(--muted-foreground)" },
});

/** Inbox body: the composer slot, type filters, then the live decrypted feed. */
export function InboxView({
  rows,
  filter,
  onFilterChange,
  loading = false,
  error = null,
  composer,
  banner,
  ...handlers
}: {
  readonly rows: readonly InboxRow[];
  readonly filter: InboxFilter;
  readonly onFilterChange: (filter: InboxFilter) => void;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly composer?: ReactNode;
  readonly banner?: ReactNode;
} & InboxItemHandlers) {
  const options = filterOptions(rows);
  const visible = filterRows(rows, filter);

  return (
    <section aria-label="Inbox" {...stylex.props(styles.page)}>
      <h2 {...stylex.props(styles.title)}>Inbox</h2>
      {composer}
      {banner}
      {error !== null && (
        <Alert variant="destructive">
          <AlertTitle>Could not load the inbox</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {options.length > 1 && (
        <div role="group" aria-label="Filter by type" {...stylex.props(styles.filters)}>
          {options.map((option) => (
            <button
              key={option.filter}
              type="button"
              aria-pressed={option.filter === filter}
              onClick={() => onFilterChange(option.filter)}
              {...stylex.props(styles.pill, option.filter === filter && styles.pillActive)}
            >
              {option.label} {option.count}
            </button>
          ))}
        </div>
      )}
      {loading && rows.length === 0 && <p {...stylex.props(styles.muted)}>Loading inbox...</p>}
      {!loading && visible.length === 0 && error === null && (
        <p {...stylex.props(styles.muted)}>
          {rows.length === 0
            ? "Nothing here yet. Send something from this page, the share sheet or the CLI."
            : "No items of this type."}
        </p>
      )}
      <div {...stylex.props(styles.list)}>
        {visible.map((row) => (
          <InboxItemCard key={row.id} row={row} {...handlers} />
        ))}
      </div>
    </section>
  );
}
