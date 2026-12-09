import * as stylex from "@stylexjs/stylex";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@dev-mesh/web-ui";
import type { PreviewCardView } from "@/lib/views/previews";

const styles = stylex.create({
  page: { display: "flex", flexDirection: "column", gap: tokens.space4 },
  title: {
    margin: 0,
    fontSize: tokens.fontSizeTitle2,
    lineHeight: tokens.lineHeightTitle2,
    fontWeight: tokens.fontWeightSemibold,
  },
  grid: {
    display: "grid",
    gap: tokens.space3,
    gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 300px), 1fr))",
    alignItems: "start",
  },
  card: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.space2,
    padding: tokens.space3,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--border)",
    borderRadius: tokens.radiusCard,
    backgroundColor: "var(--card)",
    color: "var(--card-foreground)",
    minWidth: 0,
  },
  head: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: tokens.space2 },
  label: {
    margin: 0,
    minWidth: 0,
    overflowWrap: "anywhere",
    fontSize: tokens.fontSizeBody,
    fontWeight: tokens.fontWeightSemibold,
  },
  meta: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.space2,
    fontSize: tokens.fontSizeCaption,
    color: "var(--muted-foreground)",
    fontFamily: tokens.fontMono,
  },
  linkHost: {
    margin: 0,
    fontFamily: tokens.fontMono,
    fontSize: tokens.fontSizeBody,
    fontWeight: tokens.fontWeightSemibold,
    overflowWrap: "anywhere",
  },
  dot: { width: "8px", height: "8px", flexShrink: 0, borderRadius: "50%" },
  dotOnline: { backgroundColor: "oklch(72% 0.17 150)" },
  dotOffline: { backgroundColor: "var(--muted-foreground)" },
  muted: { margin: 0, fontSize: tokens.fontSizeBodySm, color: "var(--muted-foreground)" },
});

/**
 * One live preview: what is exposed (label, port, project), where (host and
 * route) and how fresh it is. The link opens in a new tab with `noopener
 * noreferrer`, and only for a URL that passed the client-side https check; a
 * card whose URL fails it is still listed, without a link.
 */
export function PreviewCard({ card }: { readonly card: PreviewCardView }) {
  return (
    <article
      aria-label={`Preview ${card.label}`}
      data-online={card.hostOnline}
      {...stylex.props(styles.card)}
    >
      <div {...stylex.props(styles.head)}>
        <h3 {...stylex.props(styles.label)}>{card.label}</h3>
        {card.projectTag !== undefined && <Badge variant="outline">{card.projectTag}</Badge>}
        <Badge variant="secondary">{card.transportLabel}</Badge>
      </div>
      <div {...stylex.props(styles.meta)}>
        <span
          aria-hidden
          {...stylex.props(styles.dot, card.hostOnline ? styles.dotOnline : styles.dotOffline)}
        />
        <span>{card.hostName}</span>
        <span>port {card.port}</span>
        <span>{card.hostOnline ? "online" : "offline"}</span>
        <span>seen {card.lastSeenLabel}</span>
      </div>
      {card.href !== null ? (
        <>
          <p data-testid="preview-host" {...stylex.props(styles.linkHost)}>
            {card.linkHost}
          </p>
          <p {...stylex.props(styles.muted)}>
            External link — opens a page served by {card.linkHost}
          </p>
          <div>
            <Button
              size="sm"
              render={<a href={card.href} target="_blank" rel="noopener noreferrer" />}
            >
              Open preview
            </Button>
          </div>
        </>
      ) : (
        <p {...stylex.props(styles.muted)}>
          This preview published a link that is not a valid https address, so it is not shown.
        </p>
      )}
    </article>
  );
}

/** The Previews screen body: live HTTPS preview cards of every host in the workspace. */
export function PreviewCards({
  cards,
  loading = false,
  error = null,
}: {
  readonly cards: readonly PreviewCardView[];
  readonly loading?: boolean;
  readonly error?: string | null;
}) {
  return (
    <section aria-label="Previews" {...stylex.props(styles.page)}>
      <h2 {...stylex.props(styles.title)}>Previews</h2>
      {error !== null && (
        <Alert variant="destructive">
          <AlertTitle>Could not load previews</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {loading && cards.length === 0 && <p {...stylex.props(styles.muted)}>Loading previews...</p>}
      {!loading && cards.length === 0 && error === null && (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>No live previews</EmptyTitle>
            <EmptyDescription>
              Expose a local port from a host with <code>dev-mesh expose 5173</code>. It appears
              here, over valid HTTPS, while the host keeps it open.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      <div {...stylex.props(styles.grid)}>
        {cards.map((card) => (
          <PreviewCard key={card.id} card={card} />
        ))}
      </div>
    </section>
  );
}
