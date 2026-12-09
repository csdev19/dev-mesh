// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryStorage, createWebKeyStore } from "../web-keystore/keyStore";
import { SIGNED_OUT_NOTICES } from "./authGuard";

const credentials = {
  workspaceId: "ws_1",
  deviceId: "dev_1",
  deviceToken: "token-AAAAAAAAAAAAAAAAAAAAAAAA",
  workspaceKey: "key-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
  keyVersion: 1,
  convexUrl: "https://example-123.convex.cloud",
  role: "guest" as const,
  deviceName: "Web (PWA)",
};

const keyStore = createWebKeyStore(createMemoryStorage());

interface FakePlane {
  getWorkspace: ReturnType<typeof vi.fn>;
  revokeDevice: ReturnType<typeof vi.fn>;
  heartbeat: ReturnType<typeof vi.fn>;
  disconnectPresence: ReturnType<typeof vi.fn>;
}
let plane: FakePlane;
let reportAuthFailure: (error: { code: string; message: string }) => void;

vi.mock("../web-keystore/indexedDbStorage", () => ({ getBrowserKeyStore: () => keyStore }));
vi.mock("../web-keystore/persist", () => ({
  ensurePersistentStorage: async () => "granted",
}));
vi.mock("../convexRuntime", () => ({
  createConvexRuntime: (
    _url: string,
    options: { onAuthFailure: (error: { code: string; message: string }) => void },
  ) => {
    reportAuthFailure = options.onAuthFailure;
    return { url: _url, plane, close: vi.fn() };
  },
}));

import { SessionProvider, useSession } from "./SessionProvider";

function Probe() {
  const { state, signOut, signedOutNotice } = useSession();
  return (
    <div>
      <p data-testid="status">{state.status}</p>
      <p data-testid="notice">{signedOutNotice ?? "none"}</p>
      <button type="button" onClick={() => void signOut()}>
        sign out
      </button>
    </div>
  );
}

const mount = async () => {
  render(
    <SessionProvider>
      <Probe />
    </SessionProvider>,
  );
  await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("ready"));
};

beforeEach(async () => {
  await keyStore.save(credentials);
  plane = {
    getWorkspace: vi.fn(async () => ({ data: { id: "ws_1" }, error: null })),
    revokeDevice: vi.fn(async () => ({ data: undefined, error: null })),
    heartbeat: vi.fn(async () => ({ data: { sessionToken: "t" }, error: null })),
    disconnectPresence: vi.fn(async () => ({ data: undefined, error: null })),
  };
});

describe("SessionProvider", () => {
  it("wipes the credentials and shows a notice when the control plane reports DEVICE_REVOKED", async () => {
    await mount();
    act(() => reportAuthFailure({ code: "DEVICE_REVOKED", message: "revoked" }));
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("unpaired"));
    expect(screen.getByTestId("notice")).toHaveTextContent(SIGNED_OUT_NOTICES.revoked);
    expect(await keyStore.load()).toBeNull();
  });

  it("keeps the credentials when an UNAUTHORIZED only reflects a refused role", async () => {
    await mount();
    act(() => reportAuthFailure({ code: "UNAUTHORIZED", message: "role" }));
    await waitFor(() => expect(plane.getWorkspace).toHaveBeenCalled());
    await act(async () => undefined);
    expect(screen.getByTestId("status")).toHaveTextContent("ready");
    expect(await keyStore.load()).not.toBeNull();
  });

  it("wipes when UNAUTHORIZED is confirmed by the probe", async () => {
    await mount();
    plane.getWorkspace.mockResolvedValue({
      data: null,
      error: { code: "UNAUTHORIZED", message: "no" },
    });
    act(() => reportAuthFailure({ code: "UNAUTHORIZED", message: "no" }));
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("unpaired"));
    expect(screen.getByTestId("notice")).toHaveTextContent(SIGNED_OUT_NOTICES.unauthorized);
    expect(await keyStore.load()).toBeNull();
  });

  it("sign-out revokes this device first, then wipes without a notice", async () => {
    await mount();
    act(() => screen.getByRole("button", { name: "sign out" }).click());
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("unpaired"));
    expect(plane.revokeDevice).toHaveBeenCalledWith(expect.anything(), "dev_1");
    expect(screen.getByTestId("notice")).toHaveTextContent("none");
    expect(await keyStore.load()).toBeNull();
  });

  it("sign-out still wipes when the self-revoke fails or is refused", async () => {
    await mount();
    plane.revokeDevice.mockRejectedValue(new Error("offline"));
    act(() => screen.getByRole("button", { name: "sign out" }).click());
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("unpaired"));
    expect(await keyStore.load()).toBeNull();
  });
});
