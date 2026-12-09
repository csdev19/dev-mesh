import { useCallback, useEffect, useRef, useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import * as stylex from "@stylexjs/stylex";
import type { PendingJoin } from "@dev-mesh/application";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Input,
} from "@dev-mesh/web-ui";
import { AppShell } from "@/components/AppShell";
import { BackendConfirm } from "@/components/BackendConfirm";
import { QrScanner } from "@/components/QrScanner";
import { SignedOutNotice } from "@/components/SignedOutNotice";
import { env } from "@/env/client";
import { createHttpControlPlane } from "@/lib/convexRuntime";
import { browserDeviceProfile, defaultDeviceName } from "@/lib/pairing/deviceProfile";
import { finishJoin, startJoin } from "@/lib/pairing/joinDevice";
import {
  backendHost,
  formatCodeInput,
  isCompleteCode,
  needsBackendConfirmation,
  parsePairInput,
  type PairInput,
} from "@/lib/pairing/parsePairInput";
import { canScanQr } from "@/lib/pairing/scanSupport";
import { useSession } from "@/lib/session/SessionProvider";
import { getBrowserKeyStore } from "@/lib/web-keystore/indexedDbStorage";

export const Route = createFileRoute("/pair")({
  component: PairPage,
});

const styles = stylex.create({
  page: {
    width: "100%",
    maxWidth: "30rem",
    marginInline: "auto",
    display: "flex",
    flexDirection: "column",
    gap: tokens.space3,
  },
  form: { display: "flex", flexDirection: "column", gap: tokens.space3 },
  field: { display: "flex", flexDirection: "column", gap: tokens.space1 },
  label: { fontSize: tokens.fontSizeCaption, color: "var(--muted-foreground)" },
  code: {
    fontFamily: tokens.fontMono,
    fontSize: "1.25rem",
    letterSpacing: "0.12em",
    textTransform: "uppercase",
  },
  sas: {
    margin: 0,
    textAlign: "center",
    fontFamily: tokens.fontMono,
    fontSize: "3rem",
    letterSpacing: "0.35em",
    fontWeight: tokens.fontWeightSemibold,
  },
  hint: { margin: 0, fontSize: tokens.fontSizeCaption, color: "var(--muted-foreground)" },
  details: { fontSize: tokens.fontSizeBodySm, color: "var(--muted-foreground)" },
});

type Phase =
  | { readonly name: "form" }
  | { readonly name: "confirm-backend"; readonly input: PairInput }
  | { readonly name: "joining" }
  | { readonly name: "waiting"; readonly join: PendingJoin }
  | { readonly name: "done"; readonly deviceName: string; readonly role: string };

function PairPage() {
  return (
    <AppShell>
      <div {...stylex.props(styles.page)}>
        <PairScreen />
      </div>
    </AppShell>
  );
}

function PairScreen() {
  const { state, reload, signOut, signedOutNotice } = useSession();
  const navigate = useNavigate();
  const [phase, setPhase] = useState<Phase>({ name: "form" });
  const [raw, setRaw] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [customUrl, setCustomUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [scanner, setScanner] = useState(false);
  const abort = useRef<AbortController | null>(null);

  // Browser-only facts, read after mount so the server render and the first client render match.
  useEffect(() => {
    setDeviceName(defaultDeviceName(navigator.userAgent));
    setScanner(canScanQr());
    return () => abort.current?.abort();
  }, []);

  const join = useCallback(
    async (input: PairInput) => {
      setError(null);
      const keyStore = getBrowserKeyStore();
      if (keyStore === null) {
        setError("This browser cannot store the device key (IndexedDB is unavailable).");
        return;
      }
      setPhase({ name: "joining" });
      try {
        const plane = createHttpControlPlane(input.convexUrl);
        const started = await startJoin(
          plane,
          input,
          browserDeviceProfile(deviceName, navigator.userAgent),
        );
        if (started.error) {
          setError(started.error.message);
          setPhase({ name: "form" });
          return;
        }
        setPhase({ name: "waiting", join: started.data });
        const controller = new AbortController();
        abort.current = controller;
        const claimed = await finishJoin({
          plane,
          keyStore,
          join: started.data,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (claimed.error) {
          setError(claimed.error.message);
          setPhase({ name: "form" });
          return;
        }
        setPhase({ name: "done", deviceName: claimed.data.deviceName, role: claimed.data.role });
        reload();
        setTimeout(() => void navigate({ to: "/" }), 1200);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not pair this browser.");
        setPhase({ name: "form" });
      }
    },
    [deviceName, navigate, reload],
  );

  const storedUrl = state.status === "ready" ? state.credentials.convexUrl : null;

  const pair = useCallback(
    async (input: string) => {
      setError(null);
      const parsed = parsePairInput(input, {
        defaultConvexUrl: env.VITE_CONVEX_URL,
        customConvexUrl: customUrl,
      });
      if (parsed.error !== null) {
        setError(parsed.error);
        return;
      }
      if (needsBackendConfirmation(parsed.data, [storedUrl, env.VITE_CONVEX_URL])) {
        setPhase({ name: "confirm-backend", input: parsed.data });
        return;
      }
      await join(parsed.data);
    },
    [customUrl, join, storedUrl],
  );

  if (state.status === "ready" && phase.name === "form") {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Already paired</CardTitle>
          <CardDescription>
            This browser belongs to a workspace as {state.credentials.deviceName}. To join another
            one, sign out first: that removes this browser's keys.
          </CardDescription>
        </CardHeader>
        <CardFooter>
          <Button variant="destructive" onClick={() => void signOut()}>
            Sign out
          </Button>
        </CardFooter>
      </Card>
    );
  }

  if (phase.name === "confirm-backend") {
    return (
      <BackendConfirm
        host={backendHost(phase.input.convexUrl)}
        onConfirm={() => void join(phase.input)}
        onCancel={() => setPhase({ name: "form" })}
      />
    );
  }

  if (phase.name === "waiting") {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Confirm on the other device</CardTitle>
          <CardDescription>
            Check that the owner's screen shows these 4 digits, then approve there. If they differ,
            cancel.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p aria-label="Verification code" {...stylex.props(styles.sas)}>
            {phase.join.sas}
          </p>
        </CardContent>
        <CardFooter>
          <Button
            variant="outline"
            onClick={() => {
              abort.current?.abort();
              setPhase({ name: "form" });
            }}
          >
            Cancel
          </Button>
        </CardFooter>
      </Card>
    );
  }

  if (phase.name === "done") {
    return (
      <Alert>
        <AlertTitle>Paired</AlertTitle>
        <AlertDescription>
          This browser joined as {phase.deviceName} ({phase.role}).
        </AlertDescription>
      </Alert>
    );
  }

  const joining = phase.name === "joining";
  return (
    <>
      <SignedOutNotice message={signedOutNotice} />
      <Card>
        <CardHeader>
          <CardTitle>Pair this browser</CardTitle>
          <CardDescription>
            On an owner device open Nodes, choose Pair a device, then scan its QR or type the code.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            aria-label="Pair this browser"
            {...stylex.props(styles.form)}
            onSubmit={(event) => {
              event.preventDefault();
              void pair(raw);
            }}
          >
            {scanner && (
              <QrScanner
                onScan={(value) => {
                  setRaw(value);
                  void pair(value);
                }}
              />
            )}
            <label {...stylex.props(styles.field)}>
              <span {...stylex.props(styles.label)}>Pairing code or invite link</span>
              <Input
                aria-label="Pairing code"
                placeholder="XXXX-XXXX"
                value={raw}
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                disabled={joining}
                style={styles.code}
                onChange={(event) => setRaw(formatCodeInput(event.target.value))}
              />
            </label>
            <label {...stylex.props(styles.field)}>
              <span {...stylex.props(styles.label)}>Name of this device</span>
              <Input
                aria-label="Device name"
                value={deviceName}
                maxLength={64}
                disabled={joining}
                onChange={(event) => setDeviceName(event.target.value)}
              />
            </label>
            <details {...stylex.props(styles.details)}>
              <summary>Use my own Convex deployment</summary>
              <label {...stylex.props(styles.field)}>
                <span {...stylex.props(styles.label)}>
                  Convex URL (https). An invite link already carries it.
                </span>
                <Input
                  aria-label="Custom Convex URL"
                  placeholder="https://your-deployment.convex.cloud"
                  value={customUrl}
                  inputMode="url"
                  autoComplete="off"
                  disabled={joining}
                  onChange={(event) => setCustomUrl(event.target.value)}
                />
              </label>
            </details>
            {error !== null && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <Button
              type="submit"
              disabled={joining || (!isCompleteCode(raw) && !raw.includes("://"))}
            >
              {joining ? "Contacting the workspace..." : "Pair"}
            </Button>
            <p {...stylex.props(styles.hint)}>
              You will confirm a 4-digit code on both screens. The keys never leave this browser.
            </p>
          </form>
        </CardContent>
      </Card>
    </>
  );
}
