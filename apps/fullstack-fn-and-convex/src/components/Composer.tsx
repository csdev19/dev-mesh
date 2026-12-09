import { useState } from "react";
import * as stylex from "@stylexjs/stylex";
import { scanSecrets } from "@dev-mesh/domain/classifiers";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import { Alert, AlertDescription, AlertTitle, Button, Input, Textarea } from "@dev-mesh/web-ui";

const styles = stylex.create({
  form: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.space2,
    padding: tokens.space3,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--border)",
    borderRadius: tokens.radiusCard,
    backgroundColor: "var(--card)",
  },
  text: { minHeight: "5.5rem", fontFamily: tokens.fontMono, fontSize: tokens.fontSizeBodySm },
  row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: tokens.space2 },
  grow: { flexGrow: 1 },
  hint: { fontSize: tokens.fontSizeCaption, color: "var(--muted-foreground)" },
});

export interface ComposerSendInput {
  readonly text: string;
  readonly title: string | undefined;
  readonly confirmed: boolean;
}

export type ComposerSendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

/** What a secret costs: the same two minutes the use case applies. */
export const SECRET_TTL_MINUTES = 2;

/**
 * Paste and send. Text the scanner flags as a secret is never sent on the first
 * tap: the person must confirm it, and is told the item expires in two minutes.
 * The scan here only decides when to ask; `sendInboxItem` scans again and
 * refuses an unconfirmed secret on its own.
 */
export function Composer({
  onSend,
  disabled = false,
}: {
  readonly onSend: (input: ComposerSendInput) => Promise<ComposerSendResult>;
  readonly disabled?: boolean;
}) {
  const [text, setText] = useState("");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsConfirm, setNeedsConfirm] = useState(false);
  const [sent, setSent] = useState(false);

  const scan = scanSecrets(title ? `${text}\n${title}` : text);

  const send = async (confirmed: boolean) => {
    setBusy(true);
    setError(null);
    setSent(false);
    const result = await onSend({
      text,
      title: title.trim() === "" ? undefined : title.trim(),
      confirmed,
    });
    setBusy(false);
    if (result.ok) {
      setText("");
      setTitle("");
      setNeedsConfirm(false);
      setSent(true);
    } else {
      setError(result.message);
    }
  };

  const submit = () => {
    if (text.trim() === "") return;
    if (scan.hasSecret) {
      setNeedsConfirm(true);
      return;
    }
    void send(false);
  };

  return (
    <form
      aria-label="Send to your workspace"
      {...stylex.props(styles.form)}
      onSubmit={(event) => {
        event.preventDefault();
        if (!needsConfirm) submit();
      }}
    >
      <Textarea
        aria-label="Text to send"
        placeholder="Paste a link, command, snippet or note"
        value={text}
        disabled={disabled || busy}
        style={styles.text}
        onChange={(event) => {
          setText(event.target.value);
          setNeedsConfirm(false);
          setSent(false);
        }}
      />
      <Input
        aria-label="Title (optional)"
        placeholder="Title (optional)"
        value={title}
        disabled={disabled || busy}
        onChange={(event) => setTitle(event.target.value)}
      />

      {needsConfirm && (
        <Alert variant="destructive">
          <AlertTitle>This looks like a secret</AlertTitle>
          <AlertDescription>
            Detected: {scan.matches.join(", ")}. It is encrypted before it leaves this device and
            expires {SECRET_TTL_MINUTES} minutes after sending.
          </AlertDescription>
        </Alert>
      )}
      {error !== null && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <div {...stylex.props(styles.row)}>
        {sent && <span {...stylex.props(styles.hint)}>Sent.</span>}
        <span {...stylex.props(styles.grow)} />
        {needsConfirm ? (
          <>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => setNeedsConfirm(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              onClick={() => void send(true)}
            >
              Send anyway ({SECRET_TTL_MINUTES} min)
            </Button>
          </>
        ) : (
          <Button type="submit" disabled={disabled || busy || text.trim() === ""}>
            {busy ? "Sending..." : "Send"}
          </Button>
        )}
      </div>
    </form>
  );
}
