import { useEffect, useMemo, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import * as stylex from "@stylexjs/stylex";
import { SECRET_INBOX_TTL_MS } from "@dev-mesh/application";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@dev-mesh/web-ui";
import { createConvexInboxPort } from "@/lib/inbox/convexInboxPort";
import { connectConvexHttp } from "@/lib/inbox/connectConvex";
import { analyzeShare, type ShareAnalysis } from "@/lib/share/analyzeShare";
import { readShareParams, type ShareParams } from "@/lib/share/parseShareParams";
import { submitShare } from "@/lib/share/submitShare";
import type { WebCredentials } from "@/lib/web-keystore/credentials";
import { getBrowserKeyStore } from "@/lib/web-keystore/indexedDbStorage";

// The router JSON-parses search values (a shared `42` or `{"a":1}` would stop being the
// text that was shared), so the raw query string is captured before the router touches it.
let capturedSearch: string | null = null;

export const Route = createFileRoute("/share-target")({
  beforeLoad: () => {
    if (typeof window !== "undefined" && capturedSearch === null) {
      capturedSearch = window.location.search;
    }
  },
  component: ShareTargetPage,
});

type Phase =
  | { readonly name: "loading" }
  | { readonly name: "unpaired" }
  | { readonly name: "empty" }
  | {
      readonly name: "ready";
      readonly credentials: WebCredentials;
      readonly analysis: ShareAnalysis;
    };

type SendState =
  | { readonly name: "idle" }
  | { readonly name: "sending" }
  | { readonly name: "sent"; readonly expiresAt: number }
  | { readonly name: "failed"; readonly message: string };

const styles = stylex.create({
  page: {
    marginInline: "auto",
    maxWidth: "560px",
    paddingInline: tokens.space4,
    paddingBlock: tokens.space6,
  },
  stack: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.space4,
  },
  row: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.space2,
  },
  preview: {
    margin: 0,
    maxHeight: "40svh",
    overflow: "auto",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    fontFamily: "ui-monospace, monospace",
    fontSize: tokens.fontSizeBodySm,
    lineHeight: tokens.lineHeightBodySm,
    padding: tokens.space3,
    borderRadius: tokens.radiusControl,
    backgroundColor: "var(--muted)",
    color: "var(--foreground)",
  },
  muted: {
    margin: 0,
    fontSize: tokens.fontSizeBodySm,
    color: "var(--muted-foreground)",
  },
  fullWidth: {
    width: "100%",
  },
});

/** Reads the shared params and the stored device credentials, once, in the browser. */
function useSharePhase(): Phase {
  const [phase, setPhase] = useState<Phase>({ name: "loading" });

  useEffect(() => {
    let cancelled = false;
    const params: ShareParams = readShareParams(capturedSearch ?? window.location.search);
    // The shared text can be sensitive: do not leave it in the address bar or history.
    window.history.replaceState(window.history.state, "", "/share-target");

    void (async () => {
      const analysis = analyzeShare(params);
      const credentials = await getBrowserKeyStore()?.load();
      if (cancelled) return;
      if (!credentials) setPhase({ name: "unpaired" });
      else if (analysis === null) setPhase({ name: "empty" });
      else setPhase({ name: "ready", credentials, analysis });
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return phase;
}

function ShareTargetPage() {
  const phase = useSharePhase();

  return (
    <div {...stylex.props(styles.page)}>
      {phase.name === "loading" && (
        <p {...stylex.props(styles.muted)}>Reading what you shared...</p>
      )}
      {phase.name === "unpaired" && <UnpairedState />}
      {phase.name === "empty" && <EmptyState />}
      {phase.name === "ready" && (
        <ReadyState credentials={phase.credentials} analysis={phase.analysis} />
      )}
    </div>
  );
}

function UnpairedState() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Pair this device first</CardTitle>
        <CardDescription>
          This browser is not linked to a Dev Mesh workspace yet, so it has no key to encrypt what
          you shared. Pair it from a device that already belongs to your workspace, then share
          again.
        </CardDescription>
      </CardHeader>
      <CardFooter>
        <Button render={<Link to="/" />} variant="outline">
          Back to Dev Mesh
        </Button>
      </CardFooter>
    </Card>
  );
}

function EmptyState() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Nothing to send</CardTitle>
        <CardDescription>
          The share carried no text or link. Share something to Dev Mesh from another app.
        </CardDescription>
      </CardHeader>
    </Card>
  );
}

function describeKind(analysis: ShareAnalysis): string {
  const { kind, port } = analysis.classification;
  return kind === "localhost_url" && port !== undefined ? `localhost_url :${port}` : kind;
}

function ReadyState({
  credentials,
  analysis,
}: {
  credentials: WebCredentials;
  analysis: ShareAnalysis;
}) {
  const navigate = useNavigate();
  const [confirmed, setConfirmed] = useState(false);
  const [send, setSend] = useState<SendState>({ name: "idle" });
  // One id per screen: a retried tap resends the same item instead of duplicating it.
  const itemId = useMemo(() => crypto.randomUUID(), []);
  const needsConfirm = analysis.hasSecret && !confirmed;

  const submit = async (confirmedByTap: boolean) => {
    setSend({ name: "sending" });
    try {
      const result = await submitShare({
        credentials,
        analysis,
        confirmed: confirmedByTap,
        itemId,
        inbox: createConvexInboxPort(connectConvexHttp(credentials.convexUrl)),
      });
      if (result.status === "sent") {
        setSend({ name: "sent", expiresAt: result.output.expiresAt });
      } else if (result.status === "needs_confirmation") {
        setSend({ name: "idle" });
      } else {
        setSend({ name: "failed", message: result.message });
      }
    } catch (error) {
      setSend({
        name: "failed",
        message: error instanceof Error ? error.message : "Could not send.",
      });
    }
  };

  if (send.name === "sent") {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Sent to your workspace</CardTitle>
          <CardDescription>
            Encrypted on this device. It expires {new Date(send.expiresAt).toLocaleString()}.
          </CardDescription>
        </CardHeader>
        <CardFooter>
          <Button
            onClick={() => {
              window.close();
              void navigate({ to: "/" });
            }}
          >
            Close
          </Button>
        </CardFooter>
      </Card>
    );
  }

  const busy = send.name === "sending";

  return (
    <Card>
      <CardHeader>
        <CardTitle>{analysis.title ?? "Send to Dev Mesh"}</CardTitle>
        <CardDescription>Encrypted on this device before it leaves it.</CardDescription>
      </CardHeader>
      <CardContent style={styles.stack}>
        <div {...stylex.props(styles.row)}>
          <Badge variant="secondary">{describeKind(analysis)}</Badge>
        </div>
        <pre {...stylex.props(styles.preview)}>{analysis.text}</pre>

        {analysis.hasSecret && (
          <Alert variant="destructive">
            <AlertTitle>This looks like a secret</AlertTitle>
            <AlertDescription>
              Detected: {analysis.secretMatches.join(", ")}. Sending it anyway makes it expire after{" "}
              {SECRET_INBOX_TTL_MS / 60_000} minutes.
            </AlertDescription>
          </Alert>
        )}
        {send.name === "failed" && (
          <Alert variant="destructive">
            <AlertTitle>Could not send</AlertTitle>
            <AlertDescription>{send.message}</AlertDescription>
          </Alert>
        )}
      </CardContent>
      <CardFooter style={styles.stack}>
        {needsConfirm ? (
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() => {
              setConfirmed(true);
              void submit(true);
            }}
            style={styles.fullWidth}
          >
            Send anyway ({SECRET_INBOX_TTL_MS / 60_000} min)
          </Button>
        ) : (
          <Button disabled={busy} onClick={() => void submit(confirmed)} style={styles.fullWidth}>
            {busy ? "Sending..." : "Send"}
          </Button>
        )}
      </CardFooter>
    </Card>
  );
}
