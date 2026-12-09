// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DeviceRole } from "@dev-mesh/domain/schemas";
import { GuestBanner } from "../Banners";
import { NodesView } from "../NodesView";
import type { NodeView } from "@/lib/views/nodes";

const node = (overrides: Partial<NodeView> = {}): NodeView => ({
  id: "dev-2",
  name: "goodspeed",
  role: "runner",
  platform: "linux",
  arch: "x64",
  status: "online",
  isSelf: false,
  capabilities: [],
  tailscaleHost: undefined,
  lastSeenAt: undefined,
  metrics: null,
  revokedAt: undefined,
  ...overrides,
});

const renderNodes = (role: DeviceRole) =>
  render(
    <NodesView
      nodes={[node()]}
      role={role}
      now={1_000}
      pairing={<button type="button">Pair a device</button>}
      onRevoke={vi.fn()}
      onRotate={vi.fn()}
    />,
  );

describe("role gating in the Nodes view", () => {
  it("renders pairing, revoke and rotate for an owner", () => {
    renderNodes("owner");
    expect(screen.getByRole("button", { name: "Pair a device" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rotate key" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /revoke/i })).toBeInTheDocument();
  });

  it.each<DeviceRole>(["guest", "runner"])("renders no owner control for a %s", (role) => {
    renderNodes(role);
    expect(screen.getByText("goodspeed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pair a device" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rotate key" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /revoke/i })).not.toBeInTheDocument();
  });

  it("never offers to revoke the owner's own device", () => {
    render(
      <NodesView nodes={[node({ isSelf: true })]} role="owner" now={1_000} onRevoke={vi.fn()} />,
    );
    expect(screen.queryByRole("button", { name: /revoke/i })).not.toBeInTheDocument();
  });
});

describe("GuestBanner", () => {
  it("shows with a sign-out action for a guest only", () => {
    const onSignOut = vi.fn();
    const { rerender } = render(<GuestBanner role="guest" onSignOut={onSignOut} />);
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();
    rerender(<GuestBanner role="owner" onSignOut={onSignOut} />);
    expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();
    rerender(<GuestBanner role="runner" onSignOut={onSignOut} />);
    expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();
  });
});
