import type { ReactNode } from "react";
import * as stylex from "@stylexjs/stylex";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import { Alert, AlertDescription, AlertTitle, Button } from "@dev-mesh/web-ui";
import type { DeviceRole } from "@dev-mesh/domain/schemas";
import { can } from "@/lib/roles/gating";
import type { NodeView } from "@/lib/views/nodes";
import { NodeCard } from "./NodeCard";

const styles = stylex.create({
  page: { display: "flex", flexDirection: "column", gap: tokens.space4 },
  header: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: tokens.space2 },
  title: {
    margin: 0,
    flexGrow: 1,
    fontSize: tokens.fontSizeTitle2,
    lineHeight: tokens.lineHeightTitle2,
    fontWeight: tokens.fontWeightSemibold,
  },
  grid: {
    display: "grid",
    gap: tokens.space3,
    gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 300px), 1fr))",
  },
  muted: { margin: 0, fontSize: tokens.fontSizeBodySm, color: "var(--muted-foreground)" },
});

/**
 * The Nodes screen body. Owner-only controls (pairing, revoke, rotate) are
 * rendered only when the viewer's role allows them: a guest gets the read-only
 * view, and the same roles are enforced again by the services the callbacks run.
 */
export function NodesView({
  nodes,
  role,
  now,
  loading = false,
  error = null,
  pairing,
  onRevoke,
  onRotate,
  rotating = false,
  notice,
}: {
  readonly nodes: readonly NodeView[];
  readonly role: DeviceRole;
  readonly now: number;
  readonly loading?: boolean;
  readonly error?: string | null;
  /** The owner's "Pair a device" control. Rendered only for roles that may approve. */
  readonly pairing?: ReactNode;
  readonly onRevoke?: (deviceId: string) => Promise<void> | void;
  readonly onRotate?: () => Promise<void> | void;
  readonly rotating?: boolean;
  readonly notice?: ReactNode;
}) {
  const canPair = can(role, "approvePairing");
  const canRotate = can(role, "rotateKey") && onRotate !== undefined;
  const online = nodes.filter((node) => node.status === "online").length;

  return (
    <section aria-label="Nodes" {...stylex.props(styles.page)}>
      <div {...stylex.props(styles.header)}>
        <h2 {...stylex.props(styles.title)}>Nodes</h2>
        {canPair && pairing}
        {canRotate && (
          <Button variant="outline" size="sm" disabled={rotating} onClick={() => void onRotate()}>
            {rotating ? "Rotating..." : "Rotate key"}
          </Button>
        )}
      </div>
      {!loading && nodes.length > 0 && (
        <p {...stylex.props(styles.muted)}>
          {online} of {nodes.filter((node) => node.status !== "revoked").length} online
        </p>
      )}
      {notice}
      {error !== null && (
        <Alert variant="destructive">
          <AlertTitle>Could not load nodes</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {loading && nodes.length === 0 && <p {...stylex.props(styles.muted)}>Loading nodes...</p>}
      <div {...stylex.props(styles.grid)}>
        {nodes.map((node) => (
          <NodeCard
            key={node.id}
            node={node}
            viewerRole={role}
            now={now}
            onRevoke={can(role, "revokeDevice") ? onRevoke : undefined}
          />
        ))}
      </div>
    </section>
  );
}
