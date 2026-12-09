import { useCallback, useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import type { ActionDefinition, ActionRecord } from "@dev-mesh/domain/schemas";
import { Alert, AlertDescription, AlertTitle } from "@dev-mesh/web-ui";
import { ActionEditDrawer } from "@/components/ActionEditDrawer";
import { ActionsView } from "@/components/ActionsView";
import { AppShell } from "@/components/AppShell";
import { RunOutputDrawer } from "@/components/RunOutputDrawer";
import { SessionGate } from "@/components/SessionGate";
import type { ReadySession } from "@/lib/session/SessionProvider";
import { useActions, useDevices, usePresence, useRecentRuns } from "@/lib/session/useLive";
import { useNow } from "@/lib/session/useNow";
import { buildActionGroups, type ActionCardView } from "@/lib/views/actions";

export const Route = createFileRoute("/actions")({
  component: ActionsPage,
});

function ActionsPage() {
  return (
    <AppShell>
      <SessionGate>{(session) => <ActionsScreen session={session} />}</SessionGate>
    </AppShell>
  );
}

function ActionsScreen({ session }: { readonly session: ReadySession }) {
  const { actions, credentials } = session;
  const catalog = useActions(session);
  const devices = useDevices(session);
  const presence = usePresence(session);
  const runs = useRecentRuns(session);
  const now = useNow(1000);
  const [editing, setEditing] = useState<ActionCardView | null>(null);
  const [outputRunId, setOutputRunId] = useState<string | null>(null);
  const [proposed, setProposed] = useState<{ host: string; label: string } | null>(null);

  const groups = useMemo(
    () =>
      buildActionGroups({
        actions: catalog.data ?? [],
        devices: devices.data ?? [],
        presence: presence.data ?? [],
        runs: runs.data ?? [],
        self: { deviceId: credentials.deviceId, role: credentials.role },
        now,
      }),
    [
      catalog.data,
      devices.data,
      presence.data,
      runs.data,
      credentials.deviceId,
      credentials.role,
      now,
    ],
  );

  const outputCard = useMemo(() => {
    if (outputRunId === null) return null;
    for (const group of groups) {
      for (const card of group.actions) {
        const row = card.runs.find((candidate) => candidate.id === outputRunId);
        if (row !== undefined) return { card, row };
      }
    }
    return null;
  }, [groups, outputRunId]);

  const onRun = useCallback(
    async (action: ActionRecord, params: Readonly<Record<string, string>>) => {
      const result = await actions.runAction({ action, params });
      return result.error === null
        ? { ok: true as const }
        : { ok: false as const, message: result.error.message };
    },
    [actions],
  );

  const onPropose = useCallback(
    async (action: ActionRecord, definition: ActionDefinition) => {
      const result = await actions.proposeActionEdit({ action, definition });
      if (result.error !== null) return { ok: false as const, message: result.error.message };
      const host = editing?.hostName ?? "the host";
      if (result.data.approvalStatus === "pending_approval") {
        setProposed({ host, label: result.data.label });
      } else {
        setProposed(null);
      }
      return { ok: true as const };
    },
    [actions, editing],
  );

  const error = catalog.error?.message ?? runs.error?.message ?? devices.error?.message ?? null;

  return (
    <>
      <ActionsView
        groups={groups}
        now={now}
        canReadOutput={actions.can("readRunOutput")}
        loading={catalog.loading}
        error={error}
        notice={
          proposed !== null && (
            <Alert>
              <AlertTitle>Edit proposed</AlertTitle>
              <AlertDescription>
                {proposed.label} will not run until {proposed.host} approves it: run{" "}
                <code>dev-mesh approve</code> on {proposed.host}.
              </AlertDescription>
            </Alert>
          )
        }
        onRun={onRun}
        onEdit={(card) => {
          setProposed(null);
          setEditing(card);
        }}
        onOpenOutput={(row) => setOutputRunId(row.id)}
      />
      <ActionEditDrawer card={editing} onPropose={onPropose} onClose={() => setEditing(null)} />
      <RunOutputDrawer
        run={outputCard?.row ?? null}
        actionLabel={outputCard?.card.label ?? ""}
        load={actions.openRunOutput}
        onClose={() => setOutputRunId(null)}
      />
    </>
  );
}
