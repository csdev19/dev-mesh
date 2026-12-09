// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { generateSigningKeypair, generateWorkspaceKey } from "@dev-mesh/crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeDevice } from "../../test/actionFixtures";
import { makeSession, RELAY_URL } from "../../test/directoryFixtures";
import { createFakeRunner, createManualScheduler, flush, until } from "../../test/fakeRunner";
import { fakeSurfaceLoader } from "../../test/fakeSurface";
import { createAttachPlan } from "@/lib/dataPlane/attach";
import type { WebCredentials } from "@/lib/web-keystore/credentials";
import { buildSessionGroups } from "@/lib/views/sessions";
import type { HostKeyTrust } from "@/lib/services/deviceActions";
import { TerminalAccessoryBar } from "../TerminalAccessoryBar";
import { TerminalDrawer, type TerminalTarget } from "../TerminalDrawer";

const NOW = 1_800_000_000_000;

describe("TerminalAccessoryBar", () => {
  it("renders the mobile keys, marks sticky Ctrl as pressed, and keeps focus on the terminal", async () => {
    const onKey = vi.fn();
    const onPaste = vi.fn();
    const { rerender } = render(
      <TerminalAccessoryBar ctrl={false} onKey={onKey} onPaste={onPaste} />,
    );
    for (const name of [
      "Escape",
      "Tab",
      "Control (sticky)",
      "Pipe",
      "Slash",
      "Tilde",
      "Dash",
      "Paste from clipboard",
    ]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: "Control (sticky)" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    // pointerdown must not steal focus from xterm (that would close the soft keyboard).
    const esc = screen.getByRole("button", { name: "Escape" });
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    esc.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);

    await userEvent.click(esc);
    expect(onKey).toHaveBeenCalledWith(expect.objectContaining({ id: "esc" }));
    await userEvent.click(screen.getByRole("button", { name: "Paste from clipboard" }));
    expect(onPaste).toHaveBeenCalled();

    rerender(<TerminalAccessoryBar ctrl onKey={onKey} onPaste={onPaste} />);
    expect(screen.getByRole("button", { name: "Control (sticky)" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("disables every key while not attached", () => {
    render(<TerminalAccessoryBar ctrl={false} disabled onKey={vi.fn()} onPaste={vi.fn()} />);
    for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled();
  });
});

describe("TerminalDrawer", () => {
  let owner: WebCredentials;
  let guest: WebCredentials;
  let runnerKeys: Awaited<ReturnType<typeof generateSigningKeypair>>;
  let target: TerminalTarget;

  beforeEach(async () => {
    const sign = await generateSigningKeypair();
    runnerKeys = await generateSigningKeypair();
    const base = {
      workspaceId: "ws_1",
      deviceId: "dev_browser",
      deviceToken: "t".repeat(32),
      workspaceKey: generateWorkspaceKey(),
      keyVersion: 1,
      convexUrl: "https://example-123.convex.cloud",
      deviceName: "Pixel",
    };
    owner = {
      ...base,
      role: "owner",
      signPublicKey: sign.publicKey,
      signPrivateKey: sign.privateKey,
      exchangePrivateKey: "x",
    };
    guest = { ...base, role: "guest" };
    const groups = buildSessionGroups({
      sessions: [
        makeSession({ deviceId: "dev_runner", updatedAt: NOW }),
        makeSession({
          id: "r",
          deviceId: "dev_runner",
          tmuxName: "other",
          transport: "e2ee_relay",
          endpointUrl: RELAY_URL,
          updatedAt: NOW,
        }),
      ],
      devices: [
        { device: makeDevice("dev_me", { role: "owner", name: "pixel" }) },
        {
          device: makeDevice("dev_runner", {
            name: "goodspeed",
            signPublicKey: runnerKeys.publicKey,
          }),
        },
      ],
      presence: [{ deviceId: "dev_runner", online: true, lastDisconnected: 0 }],
      self: { deviceId: "dev_me", role: "owner" },
      now: NOW + 1000,
    });
    target = {
      group: groups[0]!,
      session: groups[0]!.sessions.find((s) => s.tmuxName === "main")!,
    };
  });

  function setup(credentials = owner, hostKey?: HostKeyTrust) {
    const runner = createFakeRunner({
      runnerSignPublicKey: runnerKeys.publicKey,
      runnerSignPrivateKey: runnerKeys.privateKey,
      owners: [{ deviceId: "dev_browser", signPublicKey: owner.signPublicKey!, role: "owner" }],
      workspaceId: "ws_1",
      targetDeviceId: "dev_runner",
      sessionName: "main",
    });
    const clock = createManualScheduler();
    const surface = fakeSurfaceLoader();
    const onClose = vi.fn();
    const attach = async (t: TerminalTarget) => {
      const plan = await createAttachPlan({
        credentials,
        targetDeviceId: t.group.deviceId,
        sessionName: t.session.tmuxName,
        runnerSignPublicKey: t.group.signPublicKey,
      });
      return plan.error === null && hostKey !== undefined
        ? { data: { ...plan.data, hostKey }, error: null }
        : plan;
    };
    const ui = (
      <TerminalDrawer
        target={target}
        attach={attach}
        createTransport={runner.createTransport}
        loadSurface={surface.load}
        scheduler={clock.scheduler}
        onClose={onClose}
      />
    );
    return { runner, clock, surface, onClose, ui };
  }

  const sentData = (runner: ReturnType<typeof createFakeRunner>) =>
    runner.links
      .flatMap((l) => l.received)
      .filter((f) => f.type === "data")
      .map((f) => new TextDecoder().decode(f.payload));

  it("attaches, shows the host's output, and sends typed keys and the accessory keys", async () => {
    const { runner, surface, ui } = setup();
    render(ui);
    const dialog = screen.getByRole("dialog", { name: "Terminal main on goodspeed" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Attached."), {
      timeout: 4000,
    });
    expect(screen.getByText("Tailscale")).toBeInTheDocument();

    // Output goes to the emulator, not the DOM.
    await runner.output("<img src=x onerror=alert(1)>");
    await until(() => surface.surface.written.length > 0);
    expect(surface.surface.written).toEqual(["<img src=x onerror=alert(1)>"]);
    expect(document.querySelector("img")).toBeNull();

    // Soft-keyboard text.
    surface.surface.type("ls\r");
    await until(() => sentData(runner).includes("ls\r"));

    // Accessory keys: Esc, arrow, then sticky Ctrl + soft-keyboard "c" = 0x03.
    await userEvent.click(screen.getByRole("button", { name: "Escape" }));
    await until(() => sentData(runner).includes("\x1b"));
    await userEvent.click(screen.getByRole("button", { name: "Control (sticky)" }));
    expect(screen.getByRole("button", { name: "Control (sticky)" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    act(() => surface.surface.type("c"));
    await until(() => sentData(runner).includes("\x03"));
    expect(screen.getByRole("button", { name: "Control (sticky)" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    // Application cursor mode switches the arrow sequence.
    surface.surface.appCursor = true;
    await userEvent.click(screen.getByRole("button", { name: "Arrow up" }));
    await until(() => sentData(runner).includes("\x1bOA"));
  });

  it("shows the host fingerprint and a first-use banner, and pins only after attaching", async () => {
    const commit = vi.fn(async () => undefined);
    const { runner, ui } = setup(owner, {
      firstUse: true,
      fingerprint: "ab12 cd34 ef56 7890",
      commit,
    });
    render(ui);
    const banner = await screen.findByTestId("first-use-banner");
    expect(banner).toHaveTextContent(/First connection to this host/);
    expect(banner).toHaveTextContent(/dev-mesh devices/);
    expect(banner).toHaveTextContent("ab12 cd34 ef56 7890");
    expect(screen.getByTestId("host-fingerprint")).toHaveTextContent("ab12 cd34 ef56 7890");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Attached."), {
      timeout: 4000,
    });
    expect(runner.links).toHaveLength(1);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("does not pin a first-use key when the attach never succeeds", async () => {
    const commit = vi.fn(async () => undefined);
    const { runner, ui } = setup(owner, { firstUse: true, fingerprint: "ab12", commit });
    runner.behavior.tailscale_serve = "refuse";
    runner.behavior.e2ee_relay = "refuse";
    render(ui);
    await screen.findByTestId("first-use-banner");
    await flush();
    expect(commit).not.toHaveBeenCalled();
  });

  it("shows no first-use banner for a host whose key is already pinned", async () => {
    const { ui } = setup(owner, {
      firstUse: false,
      fingerprint: "ab12 cd34 ef56 7890",
      commit: async () => undefined,
    });
    render(ui);
    await screen.findByTestId("host-fingerprint");
    expect(screen.queryByTestId("first-use-banner")).not.toBeInTheDocument();
  });

  it("announces the terminal size and follows resizes", async () => {
    const { runner, surface, ui } = setup();
    render(ui);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Attached."), {
      timeout: 4000,
    });
    await until(() => runner.resizes().length >= 1);
    expect(runner.resizes()[0]).toEqual({ cols: 80, rows: 24 });
    act(() => surface.surface.resizeTo({ cols: 100, rows: 30 }));
    await until(() => runner.resizes().length >= 2);
    expect(runner.resizes().at(-1)).toEqual({ cols: 100, rows: 30 });
  });

  it("pastes the clipboard through the emulator (bracketed paste is its job)", async () => {
    const { surface, ui } = setup();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText: async () => "echo hi" },
    });
    render(ui);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Attached."), {
      timeout: 4000,
    });
    await userEvent.click(screen.getByRole("button", { name: "Paste from clipboard" }));
    await waitFor(() => expect(surface.surface.pasted).toEqual(["echo hi"]));
  });

  it("shows a visible reconnecting state, reconnects, and repaints from a clean screen", async () => {
    const { runner, clock, surface, ui } = setup();
    render(ui);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Attached."), {
      timeout: 4000,
    });
    act(() => runner.dropAll());
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        /Reconnecting.*tmux session is still running/,
      ),
    );
    expect(screen.getByRole("button", { name: "Reconnect now" })).toBeInTheDocument();
    // Keys are inert while reconnecting.
    expect(screen.getByRole("button", { name: "Escape" })).toBeDisabled();

    // The link dropped right after attaching: backoff is 1 s +-25% jitter.
    await act(async () => {
      await clock.advance(2_000);
    });
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Attached."), {
      timeout: 4000,
    });
    expect(surface.surface.resets).toBe(1);
    expect(screen.queryByRole("button", { name: "Reconnect now" })).not.toBeInTheDocument();
  });

  it("falls back to the relay when Route 1 is unreachable and shows the Relay badge", async () => {
    const { runner, ui } = setup();
    runner.behavior.tailscale_serve = "refuse";
    render(ui);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Attached."), {
      timeout: 4000,
    });
    expect(screen.getByText("Relay")).toBeInTheDocument();
    expect(runner.links.map((l) => l.route)).toEqual(["tailscale_serve", "e2ee_relay"]);
  });

  it("Detach closes the pipe and the drawer without ending the tmux session", async () => {
    const { runner, surface, onClose, ui } = setup();
    render(ui);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Attached."), {
      timeout: 4000,
    });
    await userEvent.click(screen.getByRole("button", { name: "Detach" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(runner.links[0]!.closedByBrowser).not.toBeNull();
    expect(runner.links[0]!.received.some((f) => f.type === "close")).toBe(false);
    await flush();
    expect(runner.links).toHaveLength(1);
    void surface;
  });

  it("cleans up on unmount: disposes the emulator and closes the pipe", async () => {
    const { runner, surface, ui } = setup();
    const { unmount } = render(ui);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Attached."), {
      timeout: 4000,
    });
    unmount();
    expect(surface.surface.disposed).toBe(true);
    expect(runner.links[0]!.closedByBrowser).not.toBeNull();
  });

  it("does not open a terminal for a guest: the handler refuses and no socket is created", async () => {
    const { runner, ui } = setup(guest);
    render(ui);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "A guest device cannot open a terminal.",
      ),
    );
    expect(runner.links).toEqual([]);
    expect(screen.getByRole("button", { name: "Escape" })).toBeDisabled();
  });

  it("passes the reduced-motion preference to the emulator", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("reduce"),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as never;
    try {
      const { surface, ui } = setup();
      render(ui);
      await waitFor(() => expect(surface.options).toEqual([{ reducedMotion: true }]));
    } finally {
      window.matchMedia = original;
    }
  });

  it("renders nothing without a target", () => {
    const { container } = render(
      <TerminalDrawer target={null} attach={vi.fn()} createTransport={vi.fn()} onClose={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
