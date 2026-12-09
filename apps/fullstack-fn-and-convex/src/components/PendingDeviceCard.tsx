import * as stylex from "@stylexjs/stylex";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import { Alert, AlertDescription, Badge, Button } from "@dev-mesh/web-ui";
import type { DeviceRole } from "@dev-mesh/domain/schemas";
import { ROLE_DESCRIPTION, ROLE_LABEL } from "@/lib/roles/gating";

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
    backgroundColor: "var(--muted)",
  },
  head: { display: "flex", alignItems: "center", gap: tokens.space2 },
  name: { margin: 0, fontWeight: tokens.fontWeightSemibold, fontSize: tokens.fontSizeBody },
  sas: {
    margin: 0,
    textAlign: "center",
    fontFamily: tokens.fontMono,
    fontSize: "2.25rem",
    letterSpacing: "0.3em",
    fontWeight: tokens.fontWeightSemibold,
    color: "var(--foreground)",
  },
  hint: { margin: 0, fontSize: tokens.fontSizeCaption, color: "var(--muted-foreground)" },
  field: { display: "flex", flexDirection: "column", gap: tokens.space1 },
  label: { fontSize: tokens.fontSizeCaption, color: "var(--muted-foreground)" },
  select: {
    minHeight: "2.5rem",
    paddingInline: tokens.space2,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--border)",
    borderRadius: tokens.radiusControl,
    backgroundColor: "var(--background)",
    color: "var(--foreground)",
    fontSize: tokens.fontSizeBody,
  },
  check: {
    display: "flex",
    alignItems: "flex-start",
    gap: tokens.space2,
    fontSize: tokens.fontSizeBodySm,
  },
  actions: { display: "flex", gap: tokens.space2 },
});

export const ASSIGNABLE_ROLES: readonly DeviceRole[] = ["guest", "runner", "owner"];

/**
 * A device waiting for approval: who it says it is, the 4-digit code to compare
 * with the other screen, and the role to give it. Approve stays disabled until
 * the person ticks that the digits match, because the code is what proves the
 * device in front of them is the one that asked.
 */
export function PendingDeviceCard({
  name,
  platform,
  sas,
  role,
  onRoleChange,
  confirmed,
  onConfirmedChange,
  busy,
  error,
  onApprove,
  onReject,
}: {
  readonly name: string;
  readonly platform: string;
  readonly sas: string;
  readonly role: DeviceRole;
  readonly onRoleChange: (role: DeviceRole) => void;
  readonly confirmed: boolean;
  readonly onConfirmedChange: (confirmed: boolean) => void;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onApprove: () => void;
  readonly onReject: () => void;
}) {
  return (
    <div {...stylex.props(styles.card)} aria-label="Device waiting for approval" role="group">
      <div {...stylex.props(styles.head)}>
        <h3 {...stylex.props(styles.name)}>{name}</h3>
        <Badge variant="secondary">{platform}</Badge>
      </div>
      <p aria-label="Verification code" {...stylex.props(styles.sas)}>
        {sas}
      </p>
      <p {...stylex.props(styles.hint)}>
        Approve only if this device shows the same 4 digits. If they differ, reject: someone else
        may have used the code.
      </p>
      <label {...stylex.props(styles.field)}>
        <span {...stylex.props(styles.label)}>Role</span>
        <select
          {...stylex.props(styles.select)}
          value={role}
          disabled={busy}
          onChange={(event) => onRoleChange(event.target.value as DeviceRole)}
        >
          {ASSIGNABLE_ROLES.map((value) => (
            <option key={value} value={value}>
              {ROLE_LABEL[value]}
            </option>
          ))}
        </select>
        <span {...stylex.props(styles.hint)}>{ROLE_DESCRIPTION[role]}</span>
      </label>
      <label {...stylex.props(styles.check)}>
        <input
          type="checkbox"
          checked={confirmed}
          disabled={busy}
          onChange={(event) => onConfirmedChange(event.target.checked)}
        />
        <span>The 4 digits match on the other device</span>
      </label>
      {error !== null && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div {...stylex.props(styles.actions)}>
        <Button disabled={busy || !confirmed} onClick={onApprove}>
          Approve
        </Button>
        <Button variant="outline" disabled={busy} onClick={onReject}>
          Reject
        </Button>
      </div>
    </div>
  );
}
