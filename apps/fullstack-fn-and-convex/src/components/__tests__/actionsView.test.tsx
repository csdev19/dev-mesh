// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DeviceRole } from "@dev-mesh/domain/schemas";
import type { PresenceEntry } from "@/lib/control-plane/controlPlane";
import { makeAction, makeDevice, makeRun } from "../../test/actionFixtures";
import { buildActionGroups, type RunRowView } from "@/lib/views/actions";
import { ActionsView } from "../ActionsView";
import { ActionEditDrawer } from "../ActionEditDrawer";
import { RunOutputDrawer } from "../RunOutputDrawer";

const NOW = 1_800_000_000_000;
const presence: PresenceEntry[] = [{ deviceId: "dev_host", online: true, lastDisconnected: 0 }];

async function groupsFor(
  role: DeviceRole,
  overrides = {},
  runs = [makeRun({ status: "succeeded" })],
) {
  return buildActionGroups({
    actions: [await makeAction(overrides)],
    devices: [
      { device: makeDevice("dev_me", { role, name: "pixel" }) },
      { device: makeDevice("dev_host", { name: "goodspeed" }) },
    ],
    presence,
    runs,
    self: { deviceId: "dev_me", role },
    now: NOW,
  });
}

const onRun = vi.fn(async (_action: unknown, _params: Record<string, string>) => ({
  ok: true as const,
}));

async function renderView(
  role: DeviceRole,
  overrides = {},
  runs?: Parameters<typeof groupsFor>[2],
) {
  const groups = await groupsFor(role, overrides, runs);
  onRun.mockClear();
  return render(
    <ActionsView
      groups={groups}
      now={NOW}
      canReadOutput={role === "owner"}
      onRun={onRun}
      onEdit={vi.fn()}
      onOpenOutput={vi.fn()}
    />,
  );
}

describe("ActionsView", () => {
  it("groups by host with its presence and shows label, slug, tag and approval", async () => {
    await renderView("owner");
    const group = screen.getByRole("region", { name: "Actions on goodspeed" });
    expect(group).toHaveAttribute("data-status", "online");
    expect(screen.getByText("Unit tests")).toBeInTheDocument();
    expect(screen.getByText("unit-tests")).toBeInTheDocument();
    expect(screen.getByText("dev-mesh")).toBeInTheDocument();
    expect(screen.getByTestId("approval-badge")).toHaveTextContent(/approved/i);
  });

  it("lets an owner run once the parameters are valid", async () => {
    await renderView("owner");
    const run = screen.getByRole("button", { name: "Run" });
    expect(run).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/suite/), "packages/domain");
    expect(run).toBeEnabled();
    await userEvent.click(run);
    await waitFor(() => expect(onRun).toHaveBeenCalledTimes(1));
    expect(onRun.mock.calls[0]![1]).toEqual({ suite: "packages/domain", verbose: "no" });
    expect(await screen.findByText(/Signed and queued/)).toBeInTheDocument();
  });

  it.each(["; touch /tmp/pwned", "a b", "-rf", "$(id)"])(
    "shows an inline error and keeps Run disabled for %j",
    async (input) => {
      await renderView("owner");
      const field = screen.getByLabelText(/suite/);
      fireEvent.change(field, { target: { value: input } });
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(screen.getAllByRole("alert").length).toBeGreaterThan(0);
      expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
      expect(onRun).not.toHaveBeenCalled();
    },
  );

  it("shows the allowed pattern next to the field", async () => {
    await renderView("owner");
    expect(screen.getByText(/\[A-Za-z0-9_\.\/-\]\+/)).toBeInTheDocument();
  });

  it.each<DeviceRole>(["guest", "runner"])(
    "disables Run for a %s with the owner-only reason",
    async (role) => {
      await renderView(role);
      const run = screen.getByRole("button", { name: "Run" });
      expect(run).toBeDisabled();
      expect(run.closest("span")).toHaveAttribute("title", "Owner devices only");
      expect(screen.getAllByText("Owner devices only").length).toBeGreaterThan(0);
      fireEvent.submit(screen.getByRole("form", { name: "Run Unit tests" }));
      expect(onRun).not.toHaveBeenCalled();
    },
  );

  it("renders a pending_approval action with its warning and Run disabled", async () => {
    await renderView("owner", { approvalStatus: "pending_approval" });
    expect(screen.getByTestId("approval-badge")).toHaveTextContent(/pending/i);
    expect(screen.getByText("dev-mesh approve")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
  });

  it("renders a status pill for each recent run and gates the Output button", async () => {
    const runs = [
      makeRun({ id: "r1", status: "succeeded", outputCiphertext: "x", outputKeyVersion: 1 }),
      makeRun({ id: "r2", runId: "run_bbbbbbbbbbbbbbbb", status: "failed", exitCode: 2 }),
    ];
    await renderView("guest", {}, runs);
    const list = screen.getByRole("region", { name: "Recent runs" });
    expect(list.querySelectorAll("li")).toHaveLength(2);
    expect(list.querySelector('[data-status="failed"]')).toHaveTextContent(/exit code 2/);
    expect(screen.getByRole("button", { name: "Output" })).toBeDisabled();
  });
});

describe("RunOutputDrawer", () => {
  const row = async (): Promise<RunRowView> => {
    const [group] = await groupsFor("owner", {}, [
      makeRun({ status: "succeeded", outputCiphertext: "x", outputKeyVersion: 1 }),
    ]);
    return group!.actions[0]!.runs[0]!;
  };

  it("renders output as plain text, never as markup", async () => {
    const text = '<script>window.hacked = 1</script><img src=x onerror="alert(1)">';
    render(
      <RunOutputDrawer
        run={await row()}
        actionLabel="Unit tests"
        load={async () => ({ kind: "text", text })}
        onClose={vi.fn()}
      />,
    );
    const pre = await screen.findByLabelText("Run output");
    expect(pre.tagName).toBe("PRE");
    expect(pre.textContent).toBe(text);
    expect(pre.querySelector("script, img")).toBeNull();
    expect(document.querySelector("script[src], img[src]")).toBeNull();
  });

  it("explains a different key version", async () => {
    render(
      <RunOutputDrawer
        run={await row()}
        actionLabel="Unit tests"
        load={async () => ({ kind: "different_key" })}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText(/encrypted with a different key version/i)).toBeInTheDocument();
    expect(screen.queryByLabelText("Run output")).not.toBeInTheDocument();
  });
});

describe("ActionEditDrawer", () => {
  it("says the target host must approve with dev-mesh approve before proposing", async () => {
    const [group] = await groupsFor("owner");
    const card = group!.actions[0]!;
    const onPropose = vi.fn(async (_action: unknown, _definition: unknown) => ({
      ok: true as const,
    }));
    render(<ActionEditDrawer card={card} onPropose={onPropose} onClose={vi.fn()} />);
    const executable = await screen.findByLabelText("Executable");
    fireEvent.change(executable, { target: { value: "node" } });
    expect(await screen.findByText(/dev-mesh approve/)).toBeInTheDocument();
    expect(screen.getByText(/will not run/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Propose edit" }));
    await waitFor(() => expect(onPropose).toHaveBeenCalledTimes(1));
    expect(onPropose.mock.calls[0]![1]).toMatchObject({ executable: "node" });
  });
});
