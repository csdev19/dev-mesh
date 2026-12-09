import { useState } from "react";
import { Link } from "@tanstack/react-router";
import * as stylex from "@stylexjs/stylex";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import { Alert, AlertDescription, Badge, Button } from "@dev-mesh/web-ui";
import type { InboxRow } from "@/lib/views/inbox";

const styles = stylex.create({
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
  },
  pinned: { borderColor: "var(--primary)" },
  head: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: tokens.space2 },
  grow: { flexGrow: 1 },
  meta: { fontSize: tokens.fontSizeCaption, color: "var(--muted-foreground)" },
  title: { margin: 0, fontSize: tokens.fontSizeBody, fontWeight: tokens.fontWeightSemibold },
  body: {
    margin: 0,
    maxHeight: "16rem",
    overflow: "auto",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    fontFamily: tokens.fontMono,
    fontSize: tokens.fontSizeBodySm,
    lineHeight: tokens.lineHeightBodySm,
    padding: tokens.space2,
    borderRadius: tokens.radiusControl,
    backgroundColor: "var(--muted)",
    color: "var(--foreground)",
  },
  actions: { display: "flex", flexWrap: "wrap", gap: tokens.space2 },
  expiring: { color: "var(--destructive)" },
});

/** Under this much time left a countdown turns red. */
const URGENT_MS = 60_000;

export interface InboxItemHandlers {
  readonly onCopy: (row: InboxRow) => Promise<void> | void;
  readonly onTogglePin: (row: InboxRow) => Promise<void> | void;
  readonly onDelete: (row: InboxRow) => Promise<void> | void;
  /** Owner devices: offer a link from a command or localhost item to the Actions screen. */
  readonly canRunActions?: boolean;
}

/**
 * One decrypted inbox item. A secret carries a warning badge and a visible
 * countdown; an item this device cannot open is shown as such instead of being
 * hidden. Pin and Delete exist only on rows the viewer may manage.
 */
export function InboxItemCard({
  row,
  onCopy,
  onTogglePin,
  onDelete,
  canRunActions = false,
}: { readonly row: InboxRow } & InboxItemHandlers) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  const run = async (action: () => Promise<void> | void) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };

  return (
    <article
      aria-label={row.title ?? (row.readable ? row.kindLabel : "Unreadable item")}
      {...stylex.props(styles.card, row.pinned && styles.pinned)}
    >
      <div {...stylex.props(styles.head)}>
        <Badge variant={row.readable ? "secondary" : "outline"}>
          {row.readable ? row.kindLabel : "unreadable"}
        </Badge>
        {row.hasSecret && <Badge variant="destructive">secret</Badge>}
        {row.pinned && <Badge variant="outline">pinned</Badge>}
        <span {...stylex.props(styles.grow)} />
        {row.sourceName !== undefined && (
          <span {...stylex.props(styles.meta)}>{row.isMine ? "you" : row.sourceName}</span>
        )}
        {row.ttl !== null && (
          <span
            aria-label="Time left"
            {...stylex.props(styles.meta, row.ttl.remainingMs < URGENT_MS && styles.expiring)}
          >
            {row.ttl.expired ? "expired" : `expires in ${row.ttl.label}`}
          </span>
        )}
      </div>

      {row.readable ? (
        <>
          {row.title !== undefined && <h3 {...stylex.props(styles.title)}>{row.title}</h3>}
          <pre {...stylex.props(styles.body)}>{expanded ? row.text : row.preview}</pre>
          {row.truncated && (
            <Button size="xs" variant="ghost" onClick={() => setExpanded((value) => !value)}>
              {expanded ? "Show less" : "Show all"}
            </Button>
          )}
        </>
      ) : (
        <Alert>
          <AlertDescription>{row.unreadableMessage}</AlertDescription>
        </Alert>
      )}

      <div {...stylex.props(styles.actions)}>
        {row.readable && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await onCopy(row);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              })
            }
          >
            {copied ? "Copied" : "Copy"}
          </Button>
        )}
        {canRunActions &&
          row.readable &&
          (row.kind === "command" || row.kind === "localhost_url") && (
            <Button size="sm" variant="outline" render={<Link to="/actions" />}>
              Run action…
            </Button>
          )}
        {row.previewHref !== null && (
          <Button
            size="sm"
            variant="outline"
            render={<a href={row.previewHref} target="_blank" rel="noopener noreferrer" />}
          >
            Open Preview
          </Button>
        )}
        {row.canManage && (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run(() => onTogglePin(row))}
            >
              {row.pinned ? "Unpin" : "Pin"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void run(() => onDelete(row))}
            >
              Delete
            </Button>
          </>
        )}
      </div>
    </article>
  );
}
