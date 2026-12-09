import { useEffect, useState } from "react";
import * as stylex from "@stylexjs/stylex";
import type { ActionRun } from "@dev-mesh/domain/schemas";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import {
  Alert,
  AlertDescription,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@dev-mesh/web-ui";
import type { RunRowView } from "@/lib/views/actions";
import { DIFFERENT_KEY_MESSAGE, type RunOutputResult } from "@/lib/views/runOutput";
import { StatusPill } from "./StatusPill";

const styles = stylex.create({
  body: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.space3,
    padding: tokens.space4,
    minHeight: 0,
  },
  meta: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: tokens.space2 },
  output: {
    margin: 0,
    padding: tokens.space3,
    maxHeight: "50vh",
    overflow: "auto",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--border)",
    borderRadius: tokens.radiusControl,
    backgroundColor: "var(--muted)",
    color: "var(--foreground)",
    fontFamily: tokens.fontMono,
    fontSize: tokens.fontSizeCaption,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
  },
  muted: { margin: 0, fontSize: tokens.fontSizeBodySm, color: "var(--muted-foreground)" },
});

type Loaded = { readonly runId: string; readonly result: RunOutputResult } | null;

/**
 * The decrypted tail of one run. The text is plain: it goes into a `<pre>` as a
 * string child (React escapes it), already stripped of escape sequences by the
 * service that decrypted it. Nothing here ever receives a key.
 */
export function RunOutputDrawer({
  run,
  actionLabel,
  load,
  onClose,
}: {
  /** The live row; the drawer reloads when its status or output changes. */
  readonly run: RunRowView | null;
  readonly actionLabel: string;
  readonly load: (run: ActionRun) => Promise<RunOutputResult>;
  readonly onClose: () => void;
}) {
  const [loaded, setLoaded] = useState<Loaded>(null);
  const runId = run?.id;
  const status = run?.status;
  const hasOutput = run?.hasOutput;

  useEffect(() => {
    if (run === null) return;
    let cancelled = false;
    setLoaded(null);
    void load(run.run).then((result) => {
      if (!cancelled) setLoaded({ runId: run.id, result });
    });
    return () => {
      cancelled = true;
    };
    // Reload on the identity and lifecycle of the run, not on every new row object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, status, hasOutput, load]);

  const result = loaded !== null && loaded.runId === runId ? loaded.result : null;

  return (
    <Sheet open={run !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="bottom">
        <SheetHeader>
          <SheetTitle>Output: {actionLabel}</SheetTitle>
          <SheetDescription>
            The last 16 KB of stdout and stderr, decrypted on this device. Shown as plain text.
          </SheetDescription>
        </SheetHeader>
        {run !== null && (
          <div {...stylex.props(styles.body)}>
            <div {...stylex.props(styles.meta)}>
              <StatusPill tone={run.tone} label={run.statusLabel} />
              {run.detail !== undefined && (
                <span {...stylex.props(styles.muted)}>{run.detail}</span>
              )}
            </div>
            {result === null && <p {...stylex.props(styles.muted)}>Decrypting...</p>}
            {result?.kind === "text" && (
              <pre aria-label="Run output" {...stylex.props(styles.output)}>
                {result.text === "" ? "(no output)" : result.text}
              </pre>
            )}
            {result?.kind === "none" && (
              <p {...stylex.props(styles.muted)}>
                {run.live
                  ? "No output yet. It is sent when the run finishes."
                  : "This run produced no output."}
              </p>
            )}
            {result?.kind === "different_key" && (
              <Alert>
                <AlertDescription>{DIFFERENT_KEY_MESSAGE}</AlertDescription>
              </Alert>
            )}
            {result?.kind === "failed" && (
              <Alert variant="destructive">
                <AlertDescription>{result.message}</AlertDescription>
              </Alert>
            )}
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
