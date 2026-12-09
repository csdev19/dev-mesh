import { createFileRoute } from "@tanstack/react-router";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@dev-mesh/web-ui";
import { AppShell } from "@/components/AppShell";

export const Route = createFileRoute("/actions")({
  component: ActionsPage,
});

function ActionsPage() {
  return (
    <AppShell>
      <Empty>
        <EmptyHeader>
          <EmptyTitle>Actions are coming next</EmptyTitle>
          <EmptyDescription>
            Declared actions will be listed here, and owners will be able to run them on a node. For
            now, send and read items in the inbox.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    </AppShell>
  );
}
