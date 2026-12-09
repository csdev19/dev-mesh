import { useMemo } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { AppShell } from "@/components/AppShell";
import { PreviewCards } from "@/components/PreviewCards";
import { SessionGate } from "@/components/SessionGate";
import type { ReadySession } from "@/lib/session/SessionProvider";
import { useDevices, usePresence, usePreviews } from "@/lib/session/useLive";
import { useNow } from "@/lib/session/useNow";
import { buildPreviewCards } from "@/lib/views/previews";

export const Route = createFileRoute("/previews")({
  component: PreviewsPage,
});

function PreviewsPage() {
  return (
    <AppShell>
      <SessionGate>{(session) => <PreviewsScreen session={session} />}</SessionGate>
    </AppShell>
  );
}

function PreviewsScreen({ session }: { readonly session: ReadySession }) {
  const previews = usePreviews(session);
  const devices = useDevices(session);
  const presence = usePresence(session);
  const now = useNow(1000);
  const cards = useMemo(
    () =>
      buildPreviewCards({
        previews: previews.data ?? [],
        devices: devices.data ?? [],
        presence: presence.data ?? [],
        now,
      }),
    [previews.data, devices.data, presence.data, now],
  );
  return (
    <PreviewCards
      cards={cards}
      loading={previews.loading}
      error={previews.error?.message ?? devices.error?.message ?? null}
    />
  );
}
