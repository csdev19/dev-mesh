import { describe, expect, it } from "vitest";
import { remoteKey } from "../src/dataPlane/tmuxBridge";

describe("the per-address key behind tailscale serve", () => {
  it("uses the LAST X-Forwarded-For entry, the one the trusted hop appended", () => {
    // A tailnet client prepends its own value; `tailscale serve` appends the real peer.
    expect(remoteKey("127.0.0.1", "10.9.9.9, 100.64.0.7", 1)).toBe("100.64.0.7");
    expect(remoteKey("::1", "100.64.0.7", 1)).toBe("100.64.0.7");
    expect(remoteKey("127.0.0.1", "fd7a:115c:a1e0::1, fd7a:115c:a1e0::2", 1)).toBe(
      "fd7a:115c:a1e0::2",
    );
  });

  it("cannot be framed or evaded by a spoofed first entry", () => {
    const victim = "100.64.0.99";
    expect(remoteKey("127.0.0.1", `${victim}, 100.64.0.7`, 1)).not.toBe(victim);
    expect(remoteKey("127.0.0.1", `${victim}, 100.64.0.7`, 1)).toBe(
      remoteKey("127.0.0.1", `1.2.3.4, 100.64.0.7`, 2),
    );
  });

  it("falls back to a per-connection key when the header is absent or invalid", () => {
    expect(remoteKey("127.0.0.1", null, 7)).toBe("conn:7");
    expect(remoteKey("127.0.0.1", "", 8)).toBe("conn:8");
    expect(remoteKey("127.0.0.1", "100.64.0.7, <script>", 9)).toBe("conn:9");
    expect(remoteKey("127.0.0.1", "100.64.0.7,", 10)).toBe("conn:10");
    expect(remoteKey("127.0.0.1", "x".repeat(100), 11)).toBe("conn:11");
    expect(remoteKey("127.0.0.1", null, 7)).not.toBe(remoteKey("127.0.0.1", null, 8));
  });

  it("ignores the header entirely when the peer is not loopback", () => {
    expect(remoteKey("100.64.0.5", "1.2.3.4", 1)).toBe("100.64.0.5");
    expect(remoteKey(undefined, "1.2.3.4", 1)).toBe("unknown");
  });
});
