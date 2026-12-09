import type { ReactNode } from "react";
import * as stylex from "@stylexjs/stylex";
import type { ActionRecord } from "@dev-mesh/domain/schemas";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@dev-mesh/web-ui";
import type { ActionCardView, HostGroupView, RunRowView } from "@/lib/views/actions";
import type { NodeStatus } from "@/lib/views/nodes";
import { ActionCard, type ActionOutcome } from "./ActionCard";

const styles = stylex.create({
  page: { display: "flex", flexDirection: "column", gap: tokens.space4 },
  title: {
    margin: 0,
    fontSize: tokens.fontSizeTitle2,
    lineHeight: tokens.lineHeightTitle2,
    fontWeight: tokens.fontWeightSemibold,
  },
  group: { display: "flex", flexDirection: "column", gap: tokens.space3 },
  groupHead: { display: "flex", alignItems: "center", gap: tokens.space2 },
  groupName: { margin: 0, fontSize: tokens.fontSizeBody, fontWeight: tokens.fontWeightSemibold },
  dot: { width: "8px", height: "8px", flexShrink: 0, borderRadius: "50%" },
  dotOnline: { backgroundColor: "oklch(72% 0.17 150)" },
  dotOffline: { backgroundColor: "var(--muted-foreground)" },
  dotRevoked: { backgroundColor: "var(--destructive)" },
  grid: {
    display: "grid",
    gap: tokens.space3,
    gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 340px), 1fr))",
    alignItems: "start",
  },
  muted: { margin: 0, fontSize: tokens.fontSizeBodySm, color: "var(--muted-foreground)" },
});

const DOT: Record<NodeStatus, stylex.StyleXStyles> = {
  online: styles.dotOnline,
  offline: styles.dotOffline,
  revoked: styles.dotRevoked,
};

export interface ActionsViewProps {
  readonly groups: readonly HostGroupView[];
  readonly now: number;
  readonly canReadOutput: boolean;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly notice?: ReactNode;
  readonly onRun: (
    action: ActionRecord,
    params: Readonly<Record<string, string>>,
  ) => Promise<ActionOutcome>;
  readonly onEdit: (card: ActionCardView) => void;
  readonly onOpenOutput: (run: RunRowView) => void;
}

/** The Actions screen body: action cards grouped by host, with that host's presence. */
export function ActionsView({
  groups,
  now,
  canReadOutput,
  loading = false,
  error = null,
  notice,
  onRun,
  onEdit,
  onOpenOutput,
}: ActionsViewProps) {
  return (
    <section aria-label="Actions" {...stylex.props(styles.page)}>
      <h2 {...stylex.props(styles.title)}>Actions</h2>
      {notice}
      {error !== null && (
        <Alert variant="destructive">
          <AlertTitle>Could not load actions</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {loading && groups.length === 0 && <p {...stylex.props(styles.muted)}>Loading actions...</p>}
      {!loading && groups.length === 0 && error === null && (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>No actions yet</EmptyTitle>
            <EmptyDescription>
              A host declares and approves its own actions with the dev-mesh CLI. They appear here
              once it has.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {groups.map((group) => (
        <section
          key={group.deviceId}
          aria-label={`Actions on ${group.name}`}
          data-status={group.status}
          {...stylex.props(styles.group)}
        >
          <div {...stylex.props(styles.groupHead)}>
            <span aria-hidden {...stylex.props(styles.dot, DOT[group.status])} />
            <h3 {...stylex.props(styles.groupName)}>{group.name}</h3>
            <Badge variant={group.status === "revoked" ? "destructive" : "secondary"}>
              {group.status}
            </Badge>
          </div>
          <div {...stylex.props(styles.grid)}>
            {group.actions.map((card) => (
              <ActionCard
                key={`${card.id}:${card.action.versionHash}`}
                card={card}
                now={now}
                canReadOutput={canReadOutput}
                onRun={onRun}
                onEdit={onEdit}
                onOpenOutput={onOpenOutput}
              />
            ))}
          </div>
        </section>
      ))}
    </section>
  );
}
