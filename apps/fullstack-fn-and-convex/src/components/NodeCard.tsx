import { useEffect, useState } from "react";
import * as stylex from "@stylexjs/stylex";
import { signKeyFingerprint } from "@dev-mesh/crypto";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import { Badge, Button } from "@dev-mesh/web-ui";
import { ROLE_LABEL } from "@/lib/roles/gating";
import { canRevokeNode, formatLastSeen, type NodeStatus, type NodeView } from "@/lib/views/nodes";
import { Meter } from "./Meter";

const styles = stylex.create({
  card: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.space3,
    padding: tokens.space4,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--border)",
    borderRadius: tokens.radiusCard,
    backgroundColor: "var(--card)",
    color: "var(--card-foreground)",
  },
  revoked: { opacity: 0.55 },
  fingerprint: { fontFamily: tokens.fontMono, userSelect: "all" },
  head: { display: "flex", alignItems: "center", gap: tokens.space2, minWidth: 0 },
  name: {
    margin: 0,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: tokens.fontSizeBody,
    fontWeight: tokens.fontWeightSemibold,
  },
  spacer: { flexGrow: 1 },
  dot: { width: "8px", height: "8px", flexShrink: 0, borderRadius: "50%" },
  dotOnline: { backgroundColor: "oklch(72% 0.17 150)" },
  dotOffline: { backgroundColor: "var(--muted-foreground)" },
  dotRevoked: { backgroundColor: "var(--destructive)" },
  meta: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.space2,
    fontSize: tokens.fontSizeCaption,
    color: "var(--muted-foreground)",
    fontFamily: tokens.fontMono,
  },
  meters: { display: "flex", flexDirection: "column", gap: tokens.space1 },
  pills: {
    display: "flex",
    flexWrap: "wrap",
    gap: tokens.space1,
    margin: 0,
    padding: 0,
    listStyle: "none",
  },
  actions: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: tokens.space2 },
  confirmText: { fontSize: tokens.fontSizeCaption, color: "var(--destructive)" },
});

const STATUS_LABEL: Record<NodeStatus, string> = {
  online: "online",
  offline: "offline",
  revoked: "revoked",
};

const DOT: Record<NodeStatus, stylex.StyleXStyles> = {
  online: styles.dotOnline,
  offline: styles.dotOffline,
  revoked: styles.dotRevoked,
};

/**
 * One node: presence, role, usage meters, capability pills and, for an owner
 * only, the revoke control. The control is not rendered for anyone else, and the
 * service behind it refuses a non-owner anyway.
 */
export function NodeCard({
  node,
  viewerRole,
  now,
  onRevoke,
}: {
  readonly node: NodeView;
  readonly viewerRole: Parameters<typeof canRevokeNode>[1];
  readonly now: number;
  readonly onRevoke?: ((deviceId: string) => Promise<void> | void) | undefined;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const revocable = onRevoke !== undefined && canRevokeNode(node, viewerRole);
  const metrics = node.metrics;
  const dim = metrics?.stale === true;

  return (
    <article
      aria-label={node.name}
      data-status={node.status}
      {...stylex.props(styles.card, node.status === "revoked" && styles.revoked)}
    >
      <div {...stylex.props(styles.head)}>
        <span aria-hidden {...stylex.props(styles.dot, DOT[node.status])} />
        <h3 {...stylex.props(styles.name)}>{node.name}</h3>
        {node.isSelf && <Badge variant="outline">this device</Badge>}
        <span {...stylex.props(styles.spacer)} />
        <Badge variant={node.status === "revoked" ? "destructive" : "secondary"}>
          {STATUS_LABEL[node.status]}
        </Badge>
      </div>

      <div {...stylex.props(styles.meta)}>
        <span>{ROLE_LABEL[node.role]}</span>
        <span>{node.arch ? `${node.platform}/${node.arch}` : node.platform}</span>
        {node.tailscaleHost !== undefined && <span>{node.tailscaleHost}</span>}
        {node.status === "offline" && node.lastSeenAt !== undefined && (
          <span>seen {formatLastSeen(node.lastSeenAt, now)}</span>
        )}
      </div>

      {node.role === "owner" && node.status !== "revoked" && (
        <KeyFingerprint signPublicKey={node.signPublicKey} />
      )}

      {metrics !== null && node.status !== "revoked" && (
        <div {...stylex.props(styles.meters)}>
          <Meter label="cpu" pct={metrics.cpuPct} dim={dim} />
          <Meter label="ram" pct={metrics.memPct} dim={dim} />
          {metrics.gpuAvailable && <Meter label="gpu" pct={metrics.gpuPct} dim={dim} />}
          {dim && (
            <span {...stylex.props(styles.meta)}>
              no report since {formatLastSeen(metrics.updatedAt, now)}
            </span>
          )}
        </div>
      )}

      {node.capabilities.length > 0 && (
        <ul aria-label="Capabilities" {...stylex.props(styles.pills)}>
          {node.capabilities.map((capability) => (
            <li key={capability}>
              <Badge variant="outline">{capability}</Badge>
            </li>
          ))}
        </ul>
      )}

      {revocable && (
        <div {...stylex.props(styles.actions)}>
          {confirming ? (
            <>
              <span {...stylex.props(styles.confirmText)}>
                Revoke {node.name}? It loses access and the key should be rotated.
              </span>
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onRevoke(node.id);
                  } finally {
                    setBusy(false);
                    setConfirming(false);
                  }
                }}
              >
                Confirm revoke
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => setConfirming(false)}
              >
                Cancel
              </Button>
            </>
          ) : (
            <Button size="sm" variant="outline" onClick={() => setConfirming(true)}>
              Revoke
            </Button>
          )}
        </div>
      )}
    </article>
  );
}

/**
 * An owner device's signing-key fingerprint (first 16 hex of its SHA-256). A host
 * pins another owner only after a person compares this with what that owner's own
 * device shows (`dev-mesh trust <deviceId>` on the host).
 */
function KeyFingerprint({ signPublicKey }: { readonly signPublicKey: string }) {
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    signKeyFingerprint(signPublicKey)
      .then((value) => {
        if (!cancelled) setFingerprint(value);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [signPublicKey]);
  if (fingerprint === null) return null;
  return (
    <div {...stylex.props(styles.meta)}>
      <span>key fingerprint</span>
      <code aria-label="Key fingerprint" {...stylex.props(styles.fingerprint)}>
        {fingerprint}
      </code>
    </div>
  );
}
