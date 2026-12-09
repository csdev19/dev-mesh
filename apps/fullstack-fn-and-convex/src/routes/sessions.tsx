import { useCallback, useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { AppShell } from "@/components/AppShell";
import { SessionGate } from "@/components/SessionGate";
import { SessionsView } from "@/components/SessionsView";
import { TerminalDrawer, type TerminalTarget } from "@/components/TerminalDrawer";
import { createRouteTransport } from "@/lib/dataPlane/openTerminal";
import type { ReadySession } from "@/lib/session/SessionProvider";
import { useDevices, usePresence, useSessions } from "@/lib/session/useLive";
import { useNow } from "@/lib/session/useNow";
import { buildSessionGroups } from "@/lib/views/sessions";

export const Route = createFileRoute("/sessions")({
  component: SessionsPage,
});

function SessionsPage() {
  return (
    <AppShell>
      <SessionGate>{(session) => <SessionsScreen session={session} />}</SessionGate>
    </AppShell>
  );
}

const createTransport = createRouteTransport();

function SessionsScreen({ session }: { readonly session: ReadySession }) {
  const { actions, credentials } = session;
  const sessions = useSessions(session);
  const devices = useDevices(session);
  const presence = usePresence(session);
  const now = useNow(1000);
  const [open, setOpen] = useState<TerminalTarget | null>(null);

  const groups = useMemo(
    () =>
      buildSessionGroups({
        sessions: sessions.data ?? [],
        devices: devices.data ?? [],
        presence: presence.data ?? [],
        self: { deviceId: credentials.deviceId, role: credentials.role },
        now,
      }),
    [sessions.data, devices.data, presence.data, credentials.deviceId, credentials.role, now],
  );

  const attach = useCallback(
    (target: TerminalTarget) =>
      actions.attachTerminal({
        targetDeviceId: target.group.deviceId,
        sessionName: target.session.tmuxName,
        runnerSignPublicKey: target.group.signPublicKey,
      }),
    [actions],
  );

  return (
    <>
      <SessionsView
        groups={groups}
        role={credentials.role}
        loading={sessions.loading}
        error={sessions.error?.message ?? devices.error?.message ?? null}
        onAttach={(group, row) => {
          if (actions.can("openTerminal")) setOpen({ group, session: row });
        }}
      />
      <TerminalDrawer
        target={open}
        attach={attach}
        createTransport={createTransport}
        onClose={() => setOpen(null)}
      />
    </>
  );
}
