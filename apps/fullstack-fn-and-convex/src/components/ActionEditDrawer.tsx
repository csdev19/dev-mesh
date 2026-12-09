import { useMemo, useState } from "react";
import * as stylex from "@stylexjs/stylex";
import type { ActionDefinition, ActionRecord } from "@dev-mesh/domain/schemas";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Input,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Textarea,
} from "@dev-mesh/web-ui";
import {
  approvalCommandHint,
  buildEditedDefinition,
  draftFromAction,
  requiresHostApproval,
  type EditDraft,
} from "@/lib/views/actionEdit";
import type { ActionCardView } from "@/lib/views/actions";
import type { ActionOutcome } from "./ActionCard";

const styles = stylex.create({
  body: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.space3,
    padding: tokens.space4,
    overflowY: "auto",
  },
  field: { display: "flex", flexDirection: "column", gap: tokens.space1 },
  label: { fontSize: tokens.fontSizeBodySm, fontWeight: tokens.fontWeightSemibold },
  mono: { fontFamily: tokens.fontMono, fontSize: tokens.fontSizeBodySm },
  hint: { margin: 0, fontSize: tokens.fontSizeCaption, color: "var(--muted-foreground)" },
  error: { margin: 0, fontSize: tokens.fontSizeCaption, color: "var(--destructive)" },
  buttons: { display: "flex", flexWrap: "wrap", gap: tokens.space2 },
});

/**
 * Remote edit of an action on another host. Changing the executable, arguments,
 * working directory or timeout puts the action in `pending_approval`: the host
 * must run `dev-mesh approve` before it will run again. The drawer says so before
 * the person submits, and the submission is signed by this device.
 */
export function ActionEditDrawer({
  card,
  onPropose,
  onClose,
}: {
  readonly card: ActionCardView | null;
  readonly onPropose: (
    action: ActionRecord,
    definition: ActionDefinition,
  ) => Promise<ActionOutcome>;
  readonly onClose: () => void;
}) {
  return (
    <Sheet open={card !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right">
        {card !== null && (
          <EditForm
            key={`${card.id}:${card.action.versionHash}`}
            card={card}
            onPropose={onPropose}
            onClose={onClose}
          />
        )}
      </SheetContent>
    </Sheet>
  );
}

function EditForm({
  card,
  onPropose,
  onClose,
}: {
  readonly card: ActionCardView;
  readonly onPropose: (
    action: ActionRecord,
    definition: ActionDefinition,
  ) => Promise<ActionOutcome>;
  readonly onClose: () => void;
}) {
  const { action } = card;
  const [draft, setDraft] = useState<EditDraft>(() => draftFromAction(action));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const initial = useMemo(() => draftFromAction(action), [action]);
  const dirty = (Object.keys(draft) as (keyof EditDraft)[]).some(
    (key) => draft[key] !== initial[key],
  );
  const build = useMemo(() => buildEditedDefinition(action, draft), [action, draft]);
  const needsApproval = build.ok && requiresHostApproval(action, build.definition);

  const set = (key: keyof EditDraft) => (value: string) => {
    setDraft((previous) => ({ ...previous, [key]: value }));
    setFailure(null);
  };

  const submit = async () => {
    if (!build.ok || !dirty || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const outcome = await onPropose(action, build.definition);
      if (outcome.ok) onClose();
      else setFailure(outcome.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <SheetHeader>
        <SheetTitle>Edit {card.label}</SheetTitle>
        <SheetDescription>
          On {card.hostName}. Parameters and presets are kept as they are.
        </SheetDescription>
      </SheetHeader>
      <form
        aria-label={`Edit ${card.label}`}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        {...stylex.props(styles.body)}
      >
        <Alert variant={needsApproval ? "destructive" : undefined}>
          <AlertTitle>{needsApproval ? "Needs approval on the host" : "Approval"}</AlertTitle>
          <AlertDescription>
            {needsApproval
              ? approvalCommandHint(card.hostName)
              : "Changing the executable, arguments, working directory or timeout needs approval on the host with `dev-mesh approve`. A label or description change does not."}
          </AlertDescription>
        </Alert>

        <div {...stylex.props(styles.field)}>
          <label htmlFor="edit-label" {...stylex.props(styles.label)}>
            Label
          </label>
          <Input
            id="edit-label"
            value={draft.label}
            onChange={(e) => set("label")(e.target.value)}
          />
        </div>
        <div {...stylex.props(styles.field)}>
          <label htmlFor="edit-description" {...stylex.props(styles.label)}>
            Description
          </label>
          <Input
            id="edit-description"
            value={draft.description}
            onChange={(e) => set("description")(e.target.value)}
          />
        </div>
        <div {...stylex.props(styles.field)}>
          <label htmlFor="edit-executable" {...stylex.props(styles.label)}>
            Executable
          </label>
          <Input
            id="edit-executable"
            value={draft.executable}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => set("executable")(e.target.value)}
            style={styles.mono}
          />
          <p {...stylex.props(styles.hint)}>
            A program name or path, never a shell command. Allowed: letters, digits and . _ + / -
          </p>
        </div>
        <div {...stylex.props(styles.field)}>
          <label htmlFor="edit-args" {...stylex.props(styles.label)}>
            Arguments
          </label>
          <Textarea
            id="edit-args"
            value={draft.argsText}
            rows={4}
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => set("argsText")(e.target.value)}
            style={styles.mono}
          />
          <p {...stylex.props(styles.hint)}>
            One argument per line. Use {"{{name}}"} to insert a declared parameter.
          </p>
        </div>
        <div {...stylex.props(styles.field)}>
          <label htmlFor="edit-cwd" {...stylex.props(styles.label)}>
            Working directory
          </label>
          <Input
            id="edit-cwd"
            value={draft.cwd}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => set("cwd")(e.target.value)}
            style={styles.mono}
          />
        </div>
        <div {...stylex.props(styles.field)}>
          <label htmlFor="edit-timeout" {...stylex.props(styles.label)}>
            Timeout (seconds)
          </label>
          <Input
            id="edit-timeout"
            inputMode="numeric"
            value={draft.timeoutSeconds}
            onChange={(e) => set("timeoutSeconds")(e.target.value)}
          />
        </div>

        {dirty && !build.ok && (
          <ul aria-label="Problems" {...stylex.props(styles.error)}>
            {build.errors.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        )}
        {failure !== null && (
          <p role="alert" {...stylex.props(styles.error)}>
            {failure}
          </p>
        )}
        <div {...stylex.props(styles.buttons)}>
          <Button type="submit" disabled={!dirty || !build.ok || busy}>
            {busy ? "Signing..." : needsApproval ? "Propose edit" : "Save"}
          </Button>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </>
  );
}
