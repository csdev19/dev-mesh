import * as stylex from "@stylexjs/stylex";
import type { DeviceRole } from "@dev-mesh/domain/schemas";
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
import { can } from "@/lib/roles/gating";
import {
  GUEST_TERMINAL_MESSAGE,
  type SessionHostGroup,
  type SessionRowView,
} from "@/lib/views/sessions";

const styles = stylex.create({
  page: { display: "flex", flexDirection: "column", gap: tokens.space4 },
  title: {
    margin: 0,
    fontSize: tokens.fontSizeTitle2,
    lineHeight: tokens.lineHeightTitle2,
    fontWeight: tokens.fontWeightSemibold,
  },
  group: { display: "flex", flexDirection: "column", gap: tokens.space2 },
  groupHead: { display: "flex", alignItems: "center", gap: tokens.space2 },
  groupName: { margin: 0, fontSize: tokens.fontSizeBody, fontWeight: tokens.fontWeightSemibold },
  dot: { width: "8px", height: "8px", flexShrink: 0, borderRadius: "50%" },
  dotOnline: { backgroundColor: "oklch(72% 0.17 150)" },
  dotOffline: { backgroundColor: "var(--muted-foreground)" },
  list: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.space2,
    margin: 0,
    padding: 0,
    listStyle: "none",
  },
  row: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.space3,
    padding: tokens.space3,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--border)",
    borderRadius: tokens.radiusCard,
    backgroundColor: "var(--card)",
    color: "var(--card-foreground)",
  },
  rowMain: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.space1,
    flexGrow: 1,
    minWidth: 0,
  },
  name: {
    fontFamily: tokens.fontMono,
    fontSize: tokens.fontSizeBody,
    fontWeight: tokens.fontWeightSemibold,
    overflowWrap: "anywhere",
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
  muted: { margin: 0, fontSize: tokens.fontSizeBodySm, color: "var(--muted-foreground)" },
});

export interface SessionsViewProps {
  readonly groups: readonly SessionHostGroup[];
  readonly role: DeviceRole;
  readonly loading?: boolean;
  readonly error?: string | null;
  /** Opens the terminal drawer. Only ever called for an owner on an attachable row. */
  readonly onAttach: (group: SessionHostGroup, session: SessionRowView) => void;
}

function SessionRow({
  group,
  session,
  mayOpen,
  onAttach,
}: {
  readonly group: SessionHostGroup;
  readonly session: SessionRowView;
  readonly mayOpen: boolean;
  readonly onAttach: SessionsViewProps["onAttach"];
}) {
  return (
    <li data-session={session.tmuxName} {...stylex.props(styles.row)}>
      <div {...stylex.props(styles.rowMain)}>
        <span {...stylex.props(styles.name)}>{session.tmuxName}</span>
        <div {...stylex.props(styles.meta)}>
          <Badge variant={session.transport === "tailscale_serve" ? "secondary" : "outline"}>
            {session.transportLabel}
          </Badge>
          <span>
            {session.windows} {session.windows === 1 ? "window" : "windows"}
          </span>
          <span>{session.attachedClients} attached</span>
          <span>seen {session.lastSeenLabel}</span>
        </div>
        {mayOpen && session.attachBlockedReason !== undefined && (
          <p {...stylex.props(styles.muted)}>{session.attachBlockedReason}</p>
        )}
      </div>
      {mayOpen && (
        <Button
          size="sm"
          disabled={!session.canAttach}
          aria-label={`Attach to ${session.tmuxName} on ${group.hostName}`}
          onClick={() => onAttach(group, session)}
        >
          Attach
        </Button>
      )}
    </li>
  );
}

/**
 * The Sessions screen body: tmux sessions grouped by host with presence, route
 * badge and attached clients. Attach exists for an owner only: a guest or runner
 * sees the sessions but gets no terminal control at all, and the handler behind
 * it (`attachTerminal`) refuses them again.
 */
export function SessionsView({
  groups,
  role,
  loading = false,
  error = null,
  onAttach,
}: SessionsViewProps) {
  const mayOpen = can(role, "openTerminal");
  return (
    <section aria-label="Sessions" {...stylex.props(styles.page)}>
      <h2 {...stylex.props(styles.title)}>Sessions</h2>
      {!mayOpen && <p {...stylex.props(styles.muted)}>{GUEST_TERMINAL_MESSAGE}</p>}
      {error !== null && (
        <Alert variant="destructive">
          <AlertTitle>Could not load sessions</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {loading && groups.length === 0 && <p {...stylex.props(styles.muted)}>Loading sessions...</p>}
      {!loading && groups.length === 0 && error === null && (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>No tmux sessions</EmptyTitle>
            <EmptyDescription>
              A host publishes its tmux sessions while the dev-mesh daemon runs. They appear here
              within a minute of starting one.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {groups.map((group) => (
        <section
          key={group.deviceId}
          aria-label={`Sessions on ${group.hostName}`}
          data-online={group.online}
          {...stylex.props(styles.group)}
        >
          <div {...stylex.props(styles.groupHead)}>
            <span
              aria-hidden
              {...stylex.props(styles.dot, group.online ? styles.dotOnline : styles.dotOffline)}
            />
            <h3 {...stylex.props(styles.groupName)}>{group.hostName}</h3>
            <Badge variant="secondary">{group.online ? "online" : "offline"}</Badge>
          </div>
          <ul {...stylex.props(styles.list)}>
            {group.sessions.map((session) => (
              <SessionRow
                key={session.id}
                group={group}
                session={session}
                mayOpen={mayOpen}
                onAttach={onAttach}
              />
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}
