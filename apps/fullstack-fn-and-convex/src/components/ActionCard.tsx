import { useMemo, useState } from "react";
import * as stylex from "@stylexjs/stylex";
import type { ActionRecord } from "@dev-mesh/domain/schemas";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import { Alert, AlertDescription, Badge, Button, Input } from "@dev-mesh/web-ui";
import { evaluateParamForm, initialParamValues } from "@/lib/views/actionParams";
import type { ApprovalTone, ActionCardView, RunRowView } from "@/lib/views/actions";
import { formatLastSeen } from "@/lib/views/nodes";
import { StatusPill } from "./StatusPill";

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
  head: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: tokens.space2 },
  name: {
    margin: 0,
    minWidth: 0,
    fontSize: tokens.fontSizeBody,
    fontWeight: tokens.fontWeightSemibold,
    overflowWrap: "anywhere",
  },
  spacer: { flexGrow: 1 },
  meta: {
    margin: 0,
    fontSize: tokens.fontSizeCaption,
    color: "var(--muted-foreground)",
    fontFamily: tokens.fontMono,
    overflowWrap: "anywhere",
  },
  description: { margin: 0, fontSize: tokens.fontSizeBodySm, color: "var(--muted-foreground)" },
  form: { display: "flex", flexDirection: "column", gap: tokens.space3, margin: 0, padding: 0 },
  field: { display: "flex", flexDirection: "column", gap: tokens.space1, minWidth: 0 },
  label: { fontSize: tokens.fontSizeBodySm, fontWeight: tokens.fontWeightSemibold },
  input: { fontFamily: tokens.fontMono },
  hint: {
    margin: 0,
    fontSize: tokens.fontSizeCaption,
    color: "var(--muted-foreground)",
    fontFamily: tokens.fontMono,
    overflowWrap: "anywhere",
  },
  error: { margin: 0, fontSize: tokens.fontSizeCaption, color: "var(--destructive)" },
  presets: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: tokens.space2 },
  buttons: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: tokens.space2 },
  reason: { fontSize: tokens.fontSizeCaption, color: "var(--muted-foreground)" },
  runs: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.space2,
    margin: 0,
    padding: 0,
    listStyle: "none",
  },
  run: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.space2,
    paddingBlock: tokens.space1,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: "var(--border)",
  },
  runText: {
    minWidth: 0,
    flexGrow: 1,
    fontSize: tokens.fontSizeCaption,
    fontFamily: tokens.fontMono,
    color: "var(--muted-foreground)",
    overflowWrap: "anywhere",
  },
  sectionTitle: {
    margin: 0,
    fontSize: tokens.fontSizeCaption,
    fontWeight: tokens.fontWeightSemibold,
    color: "var(--muted-foreground)",
    textTransform: "uppercase",
  },
});

export type ActionOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

const APPROVAL_VARIANT: Record<ApprovalTone, "secondary" | "outline" | "destructive"> = {
  ok: "secondary",
  pending: "outline",
  bad: "destructive",
};

export interface ActionCardProps {
  readonly card: ActionCardView;
  readonly now: number;
  /** Whether this viewer may open the decrypted output (owner devices). */
  readonly canReadOutput: boolean;
  readonly onRun: (
    action: ActionRecord,
    params: Readonly<Record<string, string>>,
  ) => Promise<ActionOutcome>;
  readonly onEdit: (card: ActionCardView) => void;
  readonly onOpenOutput: (run: RunRowView) => void;
}

/**
 * One action: label, approval badge, the parameter form and the Run control,
 * then its newest runs. The Run button is disabled, with the reason shown as a
 * tooltip and as visible text, whenever the viewer may not run it; the handler
 * behind it refuses as well.
 */
export function ActionCard({
  card,
  now,
  canReadOutput,
  onRun,
  onEdit,
  onOpenOutput,
}: ActionCardProps) {
  const [values, setValues] = useState(() => initialParamValues(card.action.paramsSchema));
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ActionOutcome | null>(null);

  const form = useMemo(
    () => evaluateParamForm(card.action.paramsSchema, values),
    [card.action.paramsSchema, values],
  );

  const setValue = (name: string, value: string) => {
    setValues((previous) => ({ ...previous, [name]: value }));
    setTouched((previous) => new Set(previous).add(name));
    setOutcome(null);
  };

  const runReason = card.run.allowed
    ? form.valid
      ? null
      : "Fix the highlighted parameters"
    : card.run.reason;
  const runDisabled = !card.run.allowed || !form.valid || busy;
  const reasonId = `run-reason-${card.id}`;

  const submit = async () => {
    if (runDisabled) return;
    setBusy(true);
    setOutcome(null);
    try {
      setOutcome(await onRun(card.action, form.params));
    } finally {
      setBusy(false);
    }
  };

  return (
    <article
      aria-label={card.label}
      data-approval={card.approval.status}
      {...stylex.props(styles.card)}
    >
      <div {...stylex.props(styles.head)}>
        <h4 {...stylex.props(styles.name)}>{card.label}</h4>
        <Badge variant={APPROVAL_VARIANT[card.approval.tone]} data-testid="approval-badge">
          {card.approval.label}
        </Badge>
        {card.projectTag !== undefined && <Badge variant="outline">{card.projectTag}</Badge>}
        <span {...stylex.props(styles.spacer)} />
        <span {...stylex.props(styles.meta)}>{card.slug}</span>
      </div>
      {card.description !== undefined && (
        <p {...stylex.props(styles.description)}>{card.description}</p>
      )}
      {card.approval.status === "pending_approval" && (
        <Alert>
          <AlertDescription>
            An edit is waiting for {card.hostName}. It will not run until someone runs{" "}
            <code>dev-mesh approve</code> on {card.hostName}.
          </AlertDescription>
        </Alert>
      )}

      <form
        aria-label={`Run ${card.label}`}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        {...stylex.props(styles.form)}
      >
        {card.presets.length > 0 && (
          <div role="group" aria-label="Presets" {...stylex.props(styles.presets)}>
            <span {...stylex.props(styles.hint)}>presets</span>
            {card.presets.map((preset) => (
              <Button
                key={preset.name}
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  setValues({ ...initialParamValues(card.action.paramsSchema), ...preset.params });
                  setTouched(new Set(Object.keys(preset.params)));
                  setOutcome(null);
                }}
              >
                {preset.name}
              </Button>
            ))}
          </div>
        )}
        {card.params.map((param) => {
          const value = values[param.name] ?? "";
          const error =
            touched.has(param.name) || value !== "" ? form.errors[param.name] : undefined;
          const inputId = `param-${card.id}-${param.name}`;
          const hintId = `${inputId}-hint`;
          const errorId = `${inputId}-error`;
          return (
            <div key={param.name} {...stylex.props(styles.field)}>
              <label htmlFor={inputId} {...stylex.props(styles.label)}>
                {param.name}
                {param.required ? " *" : ""}
              </label>
              <Input
                id={inputId}
                type="text"
                value={value}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                aria-invalid={error !== undefined}
                aria-describedby={error === undefined ? hintId : `${hintId} ${errorId}`}
                onChange={(event) => setValue(param.name, event.target.value)}
                style={styles.input}
              />
              <p id={hintId} {...stylex.props(styles.hint)}>
                {param.hint}
              </p>
              {error !== undefined && (
                <p id={errorId} role="alert" {...stylex.props(styles.error)}>
                  {error}
                </p>
              )}
            </div>
          );
        })}

        <div {...stylex.props(styles.buttons)}>
          {/* A disabled button does not receive hover, so the tooltip sits on the wrapper. */}
          <span title={runReason ?? undefined}>
            <Button
              type="submit"
              size="sm"
              disabled={runDisabled}
              aria-describedby={runReason === null ? undefined : reasonId}
            >
              {busy ? "Signing..." : "Run"}
            </Button>
          </span>
          <span title={card.edit.reason ?? undefined}>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!card.edit.allowed}
              onClick={() => onEdit(card)}
            >
              Edit
            </Button>
          </span>
          {runReason !== null && (
            <span id={reasonId} {...stylex.props(styles.reason)}>
              {runReason}
            </span>
          )}
        </div>
        {outcome !== null &&
          (outcome.ok ? (
            <p role="status" {...stylex.props(styles.hint)}>
              Signed and queued.{" "}
              {card.hostStatus === "online"
                ? ""
                : `${card.hostName} is ${card.hostStatus}: the run expires in 60 s if its daemon does not pick it up.`}
            </p>
          ) : (
            <p role="alert" {...stylex.props(styles.error)}>
              {outcome.message}
            </p>
          ))}
      </form>

      {card.runs.length > 0 && (
        <section aria-label="Recent runs" {...stylex.props(styles.field)}>
          <h5 {...stylex.props(styles.sectionTitle)}>Recent runs</h5>
          <ul {...stylex.props(styles.runs)}>
            {card.runs.map((run) => (
              <li key={run.id} data-status={run.status} {...stylex.props(styles.run)}>
                <StatusPill tone={run.tone} label={run.statusLabel} />
                <span {...stylex.props(styles.runText)}>
                  {formatLastSeen(run.issuedAt, now)}
                  {run.durationLabel !== undefined ? ` · ${run.durationLabel}` : ""}
                  {run.detail !== undefined ? ` · ${run.detail}` : ""}
                  {run.paramsText !== "" ? ` · ${run.paramsText}` : ""}
                </span>
                {run.hasOutput && (
                  <span title={canReadOutput ? undefined : "Owner devices only"}>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={!canReadOutput}
                      onClick={() => onOpenOutput(run)}
                    >
                      Output
                    </Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </article>
  );
}
