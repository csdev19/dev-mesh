import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { AppShell } from "@/components/AppShell";
import { Composer, type ComposerSendInput } from "@/components/Composer";
import { InboxView } from "@/components/InboxView";
import { SessionGate } from "@/components/SessionGate";
import type { ReadySession } from "@/lib/session/SessionProvider";
import {
  useDeviceNames,
  useDevices,
  useInbox,
  usePresence,
  usePreviews,
} from "@/lib/session/useLive";
import { useNow } from "@/lib/session/useNow";
import { buildPreviewCards } from "@/lib/views/previews";
import { buildInboxRows, type InboxFilter, type InboxRow } from "@/lib/views/inbox";

export const Route = createFileRoute("/inbox")({
  component: InboxPage,
});

function InboxPage() {
  return (
    <AppShell>
      <SessionGate>{(session) => <InboxScreen session={session} />}</SessionGate>
    </AppShell>
  );
}

function InboxScreen({ session }: { readonly session: ReadySession }) {
  const { actions, credentials } = session;
  const inbox = useInbox(session);
  const devices = useDevices(session);
  const presence = usePresence(session);
  const previews = usePreviews(session);
  const deviceNames = useDeviceNames(devices.data);
  const now = useNow(1000);
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [actionError, setActionError] = useState<string | null>(null);

  // Stale previews are dropped against the ticking clock, so a link disappears when its host stops refreshing.
  const previewCards = useMemo(
    () =>
      buildPreviewCards({
        previews: previews.data ?? [],
        devices: devices.data ?? [],
        presence: presence.data ?? [],
        now,
      }),
    [previews.data, devices.data, presence.data, now],
  );

  const rows = useMemo(
    () =>
      buildInboxRows({
        items: inbox.data ?? [],
        deviceNames,
        self: { deviceId: credentials.deviceId, role: credentials.role },
        now,
        previews: previewCards,
      }).filter((row) => row.ttl === null || !row.ttl.expired),
    [inbox.data, deviceNames, credentials.deviceId, credentials.role, now, previewCards],
  );

  const itemRef = (row: InboxRow) => ({
    id: row.id,
    sourceDeviceId: row.isMine ? credentials.deviceId : undefined,
  });
  const report = (error: { message: string } | null) => setActionError(error?.message ?? null);

  const send = async (input: ComposerSendInput) => {
    const result = await actions.sendInbox(input);
    return result.error
      ? { ok: false as const, message: result.error.message }
      : { ok: true as const };
  };

  return (
    <InboxView
      rows={rows}
      filter={filter}
      onFilterChange={setFilter}
      loading={inbox.loading}
      error={actionError ?? inbox.error?.message ?? null}
      composer={<Composer onSend={send} />}
      canRunActions={actions.can("triggerRun")}
      onCopy={async (row) => {
        if (row.text !== undefined) await navigator.clipboard.writeText(row.text);
      }}
      onTogglePin={async (row) => report((await actions.togglePin(itemRef(row))).error)}
      onDelete={async (row) => report((await actions.removeItem(itemRef(row))).error)}
    />
  );
}
