import { useCallback, useEffect, useRef, useState } from "react";
import * as stylex from "@stylexjs/stylex";
import type { PendingJoinView } from "@dev-mesh/application";
import type { DeviceRole } from "@dev-mesh/domain/schemas";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@dev-mesh/web-ui";
import type { PendingJoinSnapshot } from "@/lib/control-plane/controlPlane";
import type { ReadySession } from "@/lib/session/SessionProvider";
import { formatTtl } from "@/lib/views/inbox";
import { useNow } from "@/lib/session/useNow";
import { PendingDeviceCard } from "./PendingDeviceCard";
import { QrCode } from "./QrCode";

const styles = stylex.create({
  body: { display: "flex", flexDirection: "column", alignItems: "center", gap: tokens.space3 },
  code: {
    margin: 0,
    fontFamily: tokens.fontMono,
    fontSize: "1.75rem",
    letterSpacing: "0.15em",
    fontWeight: tokens.fontWeightSemibold,
    userSelect: "all",
  },
  muted: {
    margin: 0,
    fontSize: tokens.fontSizeCaption,
    color: "var(--muted-foreground)",
    textAlign: "center",
  },
  full: { width: "100%" },
});

interface Offer {
  readonly sessionId: string;
  readonly code: string;
  readonly inviteUri: string;
  readonly expiresAt: number;
}

type Phase =
  | { readonly name: "opening" }
  | { readonly name: "waiting"; readonly offer: Offer }
  | { readonly name: "pending"; readonly offer: Offer; readonly view: PendingJoinView }
  | { readonly name: "approved"; readonly deviceName: string; readonly role: DeviceRole }
  | { readonly name: "ended"; readonly message: string }
  | { readonly name: "failed"; readonly message: string };

/** The owner's "Pair a device" flow: QR and code out, pending device and SAS back. */
export function PairingDialog({ session }: { readonly session: ReadySession }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        Pair a device
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          {open && <PairingFlow session={session} onDone={() => setOpen(false)} />}
        </DialogContent>
      </Dialog>
    </>
  );
}

function PairingFlow({ session, onDone }: { session: ReadySession; onDone: () => void }) {
  const { actions, plane, auth } = session;
  const [phase, setPhase] = useState<Phase>({ name: "opening" });
  const [role, setRole] = useState<DeviceRole>("guest");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const settled = useRef(false);
  const now = useNow(1000);

  // Open one pairing session for as long as the dialog is up.
  useEffect(() => {
    let cancelled = false;
    let sessionId: string | null = null;
    void (async () => {
      const opened = await actions.openPairing();
      if (cancelled) return;
      if (opened.error) {
        setPhase({ name: "failed", message: opened.error.message });
        return;
      }
      sessionId = opened.data.sessionId;
      setPhase({ name: "waiting", offer: opened.data });
    })();
    return () => {
      cancelled = true;
      // Closing the dialog closes the code, unless a device was just approved.
      if (sessionId !== null && !settled.current) void actions.rejectJoin(sessionId);
    };
  }, [actions]);

  const offer = phase.name === "waiting" || phase.name === "pending" ? phase.offer : null;

  // Live: a device that submits the code shows up without polling.
  useEffect(() => {
    if (offer === null) return;
    let cancelled = false;
    return plane.watchPending(auth, offer.sessionId, (result) => {
      if (result.error !== null || cancelled) return;
      const snapshot: PendingJoinSnapshot = result.data;
      if (snapshot.status === "expired" || snapshot.status === "cancelled") {
        setPhase({ name: "ended", message: "This pairing code is no longer valid." });
        return;
      }
      if (snapshot.status !== "pending" || snapshot.pendingDevice === null) return;
      void actions.pendingView(offer.sessionId, offer.code, snapshot).then((view) => {
        if (cancelled) return;
        if (view.error) setPhase({ name: "failed", message: view.error.message });
        else setPhase({ name: "pending", offer, view: view.data });
      });
    });
    // `offer` identity changes when the phase moves from waiting to pending; the
    // subscription only depends on the session it watches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offer?.sessionId, plane, auth, actions]);

  const approve = useCallback(async () => {
    if (phase.name !== "pending" || phase.view.sas === null) return;
    setBusy(true);
    setActionError(null);
    const result = await actions.approveJoin({
      sessionId: phase.offer.sessionId,
      code: phase.offer.code,
      assignedRole: role,
      confirmedSas: phase.view.sas,
    });
    setBusy(false);
    if (result.error) {
      setActionError(result.error.message);
      return;
    }
    settled.current = true;
    setPhase({
      name: "approved",
      deviceName: result.data.deviceName,
      role: result.data.assignedRole,
    });
  }, [actions, phase, role]);

  const reject = useCallback(async () => {
    if (phase.name !== "pending") return;
    setBusy(true);
    const result = await actions.rejectJoin(phase.offer.sessionId);
    setBusy(false);
    if (result.error) setActionError(result.error.message);
    else {
      settled.current = true;
      onDone();
    }
  }, [actions, phase, onDone]);

  return (
    <>
      <DialogHeader>
        <DialogTitle>Pair a device</DialogTitle>
        <DialogDescription>
          Scan the QR or type the code on the new device. You approve it here after comparing the
          4-digit code.
        </DialogDescription>
      </DialogHeader>

      <div {...stylex.props(styles.body)}>
        {phase.name === "opening" && (
          <p {...stylex.props(styles.muted)}>Opening a pairing code...</p>
        )}

        {(phase.name === "waiting" || phase.name === "pending") && (
          <>
            <QrCode value={phase.offer.inviteUri} label="Pairing QR code" />
            <p aria-label="Pairing code" {...stylex.props(styles.code)}>
              {phase.offer.code}
            </p>
            <p {...stylex.props(styles.muted)}>
              Expires in {formatTtl(phase.offer.expiresAt - now)}
              {phase.name === "waiting" ? ". Waiting for the device..." : ""}
            </p>
          </>
        )}

        {phase.name === "pending" &&
          phase.view.pendingDevice !== null &&
          phase.view.sas !== null && (
            <div {...stylex.props(styles.full)}>
              <PendingDeviceCard
                name={phase.view.pendingDevice.name}
                platform={phase.view.pendingDevice.platform}
                sas={phase.view.sas}
                role={role}
                onRoleChange={setRole}
                confirmed={confirmed}
                onConfirmedChange={setConfirmed}
                busy={busy}
                error={actionError}
                onApprove={() => void approve()}
                onReject={() => void reject()}
              />
            </div>
          )}

        {phase.name === "approved" && (
          <Alert>
            <AlertDescription>
              {phase.deviceName} joined as {phase.role}. It finishes pairing on its own.
            </AlertDescription>
          </Alert>
        )}
        {(phase.name === "ended" || phase.name === "failed") && (
          <Alert variant="destructive">
            <AlertDescription>{phase.message}</AlertDescription>
          </Alert>
        )}
        {(phase.name === "approved" || phase.name === "ended" || phase.name === "failed") && (
          <Button variant="outline" onClick={onDone}>
            Close
          </Button>
        )}
      </div>
    </>
  );
}
