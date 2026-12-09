import { describe, expect, it, vi } from "vitest";
import { createAuthGuard } from "./authGuard";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createAuthGuard", () => {
  it("signs out at once on DEVICE_REVOKED, without probing", async () => {
    const probe = vi.fn(async () => ({ error: null }));
    const onSignedOut = vi.fn();
    const guard = createAuthGuard({ probe, onSignedOut });
    guard({ code: "DEVICE_REVOKED" });
    await settle();
    expect(onSignedOut).toHaveBeenCalledWith("revoked");
    expect(probe).not.toHaveBeenCalled();
  });

  it("confirms UNAUTHORIZED with a probe and signs out when the probe fails too", async () => {
    const onSignedOut = vi.fn();
    const guard = createAuthGuard({
      probe: async () => ({ error: { code: "UNAUTHORIZED" } }),
      onSignedOut,
    });
    guard({ code: "UNAUTHORIZED" });
    await settle();
    expect(onSignedOut).toHaveBeenCalledWith("unauthorized");
  });

  it("reports a revocation the probe discovers as revoked", async () => {
    const onSignedOut = vi.fn();
    const guard = createAuthGuard({
      probe: async () => ({ error: { code: "DEVICE_REVOKED" } }),
      onSignedOut,
    });
    guard({ code: "UNAUTHORIZED" });
    await settle();
    expect(onSignedOut).toHaveBeenCalledWith("revoked");
  });

  it("keeps the credentials when only the role was refused", async () => {
    const onSignedOut = vi.fn();
    const guard = createAuthGuard({ probe: async () => ({ error: null }), onSignedOut });
    guard({ code: "UNAUTHORIZED" });
    await settle();
    expect(onSignedOut).not.toHaveBeenCalled();
  });

  it("never signs out on a network failure or another error", async () => {
    const onSignedOut = vi.fn();
    const guard = createAuthGuard({
      probe: async () => ({ error: { code: "INVALID_ARGUMENT" } }),
      onSignedOut,
    });
    guard({ code: "UNAUTHORIZED" });
    guard({ code: "INVALID_ARGUMENT" });
    guard({ code: "CONFLICT" });
    await settle();
    const throwing = createAuthGuard({
      probe: async () => {
        throw new Error("offline");
      },
      onSignedOut,
    });
    throwing({ code: "UNAUTHORIZED" });
    await settle();
    expect(onSignedOut).not.toHaveBeenCalled();
  });

  it("fires once, and does not stack probes", async () => {
    const probe = vi.fn(async () => ({ error: { code: "UNAUTHORIZED" } }));
    const onSignedOut = vi.fn();
    const guard = createAuthGuard({ probe, onSignedOut });
    guard({ code: "UNAUTHORIZED" });
    guard({ code: "UNAUTHORIZED" });
    await settle();
    guard({ code: "DEVICE_REVOKED" });
    await settle();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(onSignedOut).toHaveBeenCalledTimes(1);
  });
});
