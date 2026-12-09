import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Alert, AlertDescription } from "@dev-mesh/web-ui";
import { AppShell } from "@/components/AppShell";
import { NodesView } from "@/components/NodesView";
import { PairingDialog } from "@/components/PairingDialog";
import { SessionGate } from "@/components/SessionGate";
import type { ReadySession } from "@/lib/session/SessionProvider";
import { useDevices, usePresence } from "@/lib/session/useLive";
import { useNow } from "@/lib/session/useNow";
import { buildNodeViews } from "@/lib/views/nodes";

export const Route = createFileRoute("/")({
  component: NodesPage,
});

function NodesPage() {
  return (
    <AppShell>
      <SessionGate>{(session) => <NodesScreen session={session} />}</SessionGate>
    </AppShell>
  );
}

function NodesScreen({ session }: { readonly session: ReadySession }) {
  const { actions, credentials } = session;
  const devices = useDevices(session);
  const presence = usePresence(session);
  const now = useNow(5000);
  const [rotating, setRotating] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const nodes = useMemo(
    () =>
      buildNodeViews({
        devices: devices.data ?? [],
        presence: presence.data ?? [],
        selfDeviceId: credentials.deviceId,
        now,
      }),
    [devices.data, presence.data, credentials.deviceId, now],
  );

  return (
    <NodesView
      nodes={nodes}
      role={credentials.role}
      now={now}
      loading={devices.loading}
      error={devices.error?.message ?? presence.error?.message ?? null}
      pairing={<PairingDialog session={session} />}
      rotating={rotating}
      notice={
        message === null ? null : (
          <Alert variant={message.kind === "error" ? "destructive" : "default"}>
            <AlertDescription>{message.text}</AlertDescription>
          </Alert>
        )
      }
      onRevoke={async (deviceId) => {
        const name = nodes.find((node) => node.id === deviceId)?.name ?? "The device";
        const result = await actions.revokeDevice(deviceId);
        setMessage(
          result.error
            ? { kind: "error", text: result.error.message }
            : {
                kind: "ok",
                text: `${name} was revoked. Rotate the workspace key so it cannot read future items.`,
              },
        );
      }}
      onRotate={async () => {
        setRotating(true);
        const result = await actions.rotateKey();
        setRotating(false);
        setMessage(
          result.error
            ? { kind: "error", text: result.error.message }
            : { kind: "ok", text: `Key rotated to version ${result.data.keyVersion}.` },
        );
      }}
    />
  );
}
