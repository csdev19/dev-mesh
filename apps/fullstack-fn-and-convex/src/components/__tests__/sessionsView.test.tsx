// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DeviceRole } from "@dev-mesh/domain/schemas";
import { makeDevice } from "../../test/actionFixtures";
import { makeSession, RELAY_URL } from "../../test/directoryFixtures";
import { buildSessionGroups } from "@/lib/views/sessions";
import { SessionsView } from "../SessionsView";

const NOW = 1_800_000_000_000;
const devices = [
  { device: makeDevice("dev_me", { role: "owner", name: "pixel" }) },
  { device: makeDevice("dev_host", { name: "goodspeed" }) },
  { device: makeDevice("dev_mini", { name: "mini" }) },
];
const presence = [
  { deviceId: "dev_host", online: true, lastDisconnected: 0 },
  { deviceId: "dev_mini", online: false, lastDisconnected: NOW - 1000 },
];
const sessions = [
  makeSession({ id: "a", tmuxName: "main", attachedClients: 2, updatedAt: NOW }),
  makeSession({
    id: "b",
    deviceId: "dev_mini",
    tmuxName: "ops",
    transport: "e2ee_relay",
    endpointUrl: RELAY_URL,
    attachedClients: 0,
    updatedAt: NOW,
  }),
];

function renderFor(role: DeviceRole, onAttach = vi.fn()) {
  const groups = buildSessionGroups({
    sessions,
    devices,
    presence,
    self: { deviceId: "dev_me", role },
    now: NOW + 1000,
  });
  render(<SessionsView groups={groups} role={role} onAttach={onAttach} />);
  return onAttach;
}

describe("Sessions list", () => {
  it("groups sessions by host with online state, transport badge and attached clients", () => {
    renderFor("owner");
    const host = screen.getByRole("region", { name: "Sessions on goodspeed" });
    expect(host).toHaveAttribute("data-online", "true");
    expect(within(host).getByText("main")).toBeInTheDocument();
    expect(within(host).getByText("Tailscale")).toBeInTheDocument();
    expect(within(host).getByText("2 attached")).toBeInTheDocument();
    expect(within(host).getByText("online")).toBeInTheDocument();

    const mini = screen.getByRole("region", { name: "Sessions on mini" });
    expect(mini).toHaveAttribute("data-online", "false");
    expect(within(mini).getByText("Relay")).toBeInTheDocument();
    expect(within(mini).getByText("0 attached")).toBeInTheDocument();
    expect(within(mini).getByText("offline")).toBeInTheDocument();
  });

  it("lets an owner attach to an online host and calls the handler with the session", async () => {
    const onAttach = renderFor("owner");
    const attach = screen.getByRole("button", { name: "Attach to main on goodspeed" });
    expect(attach).toBeEnabled();
    await userEvent.click(attach);
    expect(onAttach).toHaveBeenCalledTimes(1);
    expect(onAttach.mock.calls[0]![0]).toMatchObject({ deviceId: "dev_host" });
    expect(onAttach.mock.calls[0]![1]).toMatchObject({ tmuxName: "main" });
  });

  it("disables Attach for an offline host and says why", () => {
    renderFor("owner");
    expect(screen.getByRole("button", { name: "Attach to ops on mini" })).toBeDisabled();
    expect(screen.getByText("mini is offline.")).toBeInTheDocument();
  });

  it.each<DeviceRole>(["guest", "runner"])("renders no Attach control at all for a %s", (role) => {
    const onAttach = renderFor(role);
    expect(screen.queryByRole("button", { name: /attach/i })).not.toBeInTheDocument();
    expect(screen.getByText("Terminals are for owner devices only.")).toBeInTheDocument();
    // The sessions themselves stay visible.
    expect(screen.getByText("main")).toBeInTheDocument();
    expect(onAttach).not.toHaveBeenCalled();
  });

  it("shows an empty state, a loading line and an error", () => {
    const { rerender } = render(
      <SessionsView groups={[]} role="owner" loading onAttach={vi.fn()} />,
    );
    expect(screen.getByText("Loading sessions...")).toBeInTheDocument();
    rerender(<SessionsView groups={[]} role="owner" onAttach={vi.fn()} />);
    expect(screen.getByText("No tmux sessions")).toBeInTheDocument();
    rerender(<SessionsView groups={[]} role="owner" error="boom" onAttach={vi.fn()} />);
    expect(screen.getByText("boom")).toBeInTheDocument();
  });
});
