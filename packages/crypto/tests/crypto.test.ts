import { describe, expect, it } from "vitest";
import {
  CRYPTO_PROTOCOL_VERSION,
  base64urlDecode,
  base64urlEncode,
  buildRecordAad,
  canonicalJson,
  decryptPayload,
  decryptPayloadText,
  deriveExchangePublicKey,
  deriveSasCode,
  deriveWorkspaceHash,
  encryptPayload,
  generateDeviceToken,
  generateExchangeKeypair,
  generatePairingCode,
  generateSigningKeypair,
  generateWorkspaceKey,
  hashPairingCode,
  hashToken,
  normalizePairingCode,
  openPayload,
  openWorkspaceKey,
  sealPayload,
  sealWorkspaceKey,
  sha256Hex,
  signKeyFingerprint,
  signCanonical,
  verifyCanonical,
} from "../src/index";
import type { SasInput } from "../src/index";

const flip = (value: string): string => {
  const bytes = base64urlDecode(value);
  bytes[0] = (bytes[0] ?? 0) ^ 1;
  return base64urlEncode(bytes);
};

describe("protocol", () => {
  it("exposes protocol version 1", () => {
    expect(CRYPTO_PROTOCOL_VERSION).toBe(1);
  });
});

describe("encoding", () => {
  it("roundtrips base64url and rejects malformed input", () => {
    const bytes = new Uint8Array([0, 255, 254, 1, 2, 3, 250]);
    const encoded = base64urlEncode(bytes);
    expect(encoded).not.toMatch(/[+/=]/);
    expect(base64urlDecode(encoded)).toEqual(bytes);
    expect(() => base64urlDecode("a+b")).toThrow();
    expect(() => base64urlDecode("a")).toThrow();
  });

  it("produces canonical JSON independent of key order, including nested", () => {
    const a = { b: 1, a: { y: [1, { d: 4, c: 3 }], x: "s" }, z: null };
    const b = { z: null, a: { x: "s", y: [1, { c: 3, d: 4 }] }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"x":"s","y":[1,{"c":3,"d":4}]},"b":1,"z":null}');
  });

  it("omits undefined members and rejects unrepresentable values", () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalJson({ a: 1n })).toThrow(TypeError);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(TypeError);
  });

  it("generates 8-char Crockford pairing codes as XXXX-XXXX", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const code = generatePairingCode();
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
      expect(normalizePairingCode(code)).toBe(code);
      seen.add(code);
    }
    expect(seen.size).toBeGreaterThan(190);
  });

  it("normalizes user-typed codes and rejects invalid ones", () => {
    expect(normalizePairingCode("abcd efgh")).toBe("ABCD-EFGH");
    expect(normalizePairingCode("ABCDEFGH")).toBe("ABCD-EFGH");
    expect(normalizePairingCode("0I1L-O0ab")).toBe("0111-00AB");
    expect(normalizePairingCode("ABCD-EFG")).toBeNull();
    expect(normalizePairingCode("ABCD-EFGHJ")).toBeNull();
    expect(normalizePairingCode("ABCD-EFGU")).toBeNull();
    expect(normalizePairingCode("")).toBeNull();
  });
});

describe("hashing", () => {
  it("matches the SHA-256 test vector", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("fingerprints a signing key as the first 16 hex of its SHA-256, in groups of four", async () => {
    // sha256("abc") starts with ba7816bf8f01cfea.
    expect(await signKeyFingerprint("abc")).toBe("ba78 16bf 8f01 cfea");
    expect(await signKeyFingerprint("abd")).not.toBe(await signKeyFingerprint("abc"));
  });

  it("hashes tokens stably and distinctly from raw sha256", async () => {
    const token = generateDeviceToken();
    expect(token).toHaveLength(43);
    expect(await hashToken(token)).toBe(await hashToken(token));
    expect(await hashToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashToken(token)).not.toBe(await sha256Hex(token));
    expect(await hashToken(token)).not.toBe(await hashToken(generateDeviceToken()));
  });

  it("hashes pairing codes after normalization", async () => {
    const hash = await hashPairingCode("abcd-efgh");
    expect(hash).toBe(await hashPairingCode("ABCDEFGH"));
    expect(hash).not.toBe(await hashPairingCode("ABCD-EFGJ"));
    expect(await hashPairingCode("short")).toBeNull();
  });

  it("derives a stable opaque workspace hash", async () => {
    const key = generateWorkspaceKey();
    const hash = await deriveWorkspaceHash(key);
    expect(hash).toBe(await deriveWorkspaceHash(key));
    expect(hash).not.toContain(key);
    expect(hash).not.toBe(await deriveWorkspaceHash(generateWorkspaceKey()));
  });

  describe("SAS", () => {
    async function identities() {
      const [ownerSign, joinerSign, joinerExchange] = await Promise.all([
        generateSigningKeypair(),
        generateSigningKeypair(),
        generateExchangeKeypair(),
      ]);
      const input: SasInput = {
        code: "ABCD-EFGH",
        owner: { name: "owner-box", signPublicKey: ownerSign.publicKey },
        joiner: {
          name: "laptop",
          platform: "linux",
          arch: "x86_64",
          capabilities: ["docker"],
          signPublicKey: joinerSign.publicKey,
          exchangePublicKey: joinerExchange.publicKey,
        },
      };
      return { input, ownerSign, joinerSign, joinerExchange };
    }

    it("is a deterministic 4-digit value that normalizes the code", async () => {
      const { input } = await identities();
      const sas = await deriveSasCode(input);
      expect(sas).toMatch(/^\d{4}$/);
      expect(sas).toBe(await deriveSasCode(input));
      expect(sas).toBe(await deriveSasCode({ ...input, code: "abcdefgh" }));
    });

    it("spreads over the digit space", async () => {
      const { input } = await identities();
      const outputs = new Set<string>();
      for (let i = 0; i < 300; i += 1) {
        const key = (await generateExchangeKeypair()).publicKey;
        outputs.add(
          await deriveSasCode({ ...input, joiner: { ...input.joiner, exchangePublicKey: key } }),
        );
      }
      expect(outputs.size).toBeGreaterThan(250);
    });

    it("changes when any joiner or owner field changes", async () => {
      const { input } = await identities();
      const base = await deriveSasCode(input);
      const otherSign = (await generateSigningKeypair()).publicKey;
      const otherExchange = (await generateExchangeKeypair()).publicKey;
      const variants: SasInput[] = [
        { ...input, code: "ABCD-EFGJ" },
        { ...input, owner: { ...input.owner, name: "other-owner" } },
        { ...input, owner: { ...input.owner, signPublicKey: otherSign } },
        { ...input, joiner: { ...input.joiner, name: "phone" } },
        { ...input, joiner: { ...input.joiner, platform: "macos" } },
        { ...input, joiner: { ...input.joiner, arch: "arm64" } },
        { ...input, joiner: { ...input.joiner, arch: undefined } },
        { ...input, joiner: { ...input.joiner, capabilities: ["docker", "gpu"] } },
        { ...input, joiner: { ...input.joiner, capabilities: [] } },
        { ...input, joiner: { ...input.joiner, tailscaleHost: "box.ts.net" } },
        { ...input, joiner: { ...input.joiner, signPublicKey: otherSign } },
        { ...input, joiner: { ...input.joiner, exchangePublicKey: otherExchange } },
      ];
      // Each variant differs by one field; a 1/10000 digit collision is possible,
      // so require that essentially all of them move the digits.
      let changed = 0;
      for (const variant of variants) {
        if ((await deriveSasCode(variant)) !== base) changed += 1;
      }
      expect(changed).toBeGreaterThanOrEqual(variants.length - 1);
    });

    it("is domain separated from a bare hash of the same fields", async () => {
      const { input } = await identities();
      const plain = await sha256Hex(`${input.code}${input.joiner.exchangePublicKey}`);
      expect(await deriveSasCode(input)).not.toBe(
        String(Number.parseInt(plain.slice(0, 8), 16) % 10000).padStart(4, "0"),
      );
    });

    it("rejects undecodable, non-canonical or wrong-length keys and bad codes", async () => {
      const { input } = await identities();
      const bad = [
        "not base64!",
        "",
        "AAAA",
        `${input.joiner.signPublicKey}A`,
        `${input.joiner.signPublicKey.slice(0, -1)}B`,
      ];
      for (const key of bad) {
        await expect(
          deriveSasCode({ ...input, joiner: { ...input.joiner, signPublicKey: key } }),
        ).rejects.toThrow(RangeError);
        await expect(
          deriveSasCode({ ...input, joiner: { ...input.joiner, exchangePublicKey: key } }),
        ).rejects.toThrow(RangeError);
        await expect(
          deriveSasCode({ ...input, owner: { ...input.owner, signPublicKey: key } }),
        ).rejects.toThrow(RangeError);
      }
      await expect(deriveSasCode({ ...input, code: "short" })).rejects.toThrow(RangeError);
    });
  });
});

describe("symmetric AES-256-GCM", () => {
  const aad = buildRecordAad({ workspaceId: "w1", recordType: "inbox", recordId: "r1" });

  it("generates 256-bit keys", () => {
    expect(base64urlDecode(generateWorkspaceKey())).toHaveLength(32);
    expect(generateWorkspaceKey()).not.toBe(generateWorkspaceKey());
  });

  it("roundtrips text and bytes with a fresh nonce each time", async () => {
    const key = generateWorkspaceKey();
    const one = await encryptPayload(key, "hello mesh", aad);
    const two = await encryptPayload(key, "hello mesh", aad);
    expect(one.nonce).not.toBe(two.nonce);
    expect(one.ciphertext).not.toBe(two.ciphertext);
    expect(base64urlDecode(one.nonce)).toHaveLength(12);
    expect(await decryptPayloadText(key, one.ciphertext, one.nonce, aad)).toEqual({
      data: "hello mesh",
      error: null,
    });
    const bytes = new Uint8Array([1, 2, 3]);
    const blob = await encryptPayload(key, bytes, aad);
    const out = await decryptPayload(key, blob.ciphertext, blob.nonce, aad);
    expect(out.data).toEqual(bytes);
  });

  it("returns DECRYPT_FAILED for modified ciphertext, nonce, wrong AAD or wrong key", async () => {
    const key = generateWorkspaceKey();
    const blob = await encryptPayload(key, "secret", aad);
    const failed = { data: null, error: { code: "DECRYPT_FAILED" } };
    const cases = [
      await decryptPayload(key, flip(blob.ciphertext), blob.nonce, aad),
      await decryptPayload(key, blob.ciphertext, flip(blob.nonce), aad),
      await decryptPayload(
        key,
        blob.ciphertext,
        blob.nonce,
        buildRecordAad({ workspaceId: "w1", recordType: "inbox", recordId: "r2" }),
      ),
      await decryptPayload(generateWorkspaceKey(), blob.ciphertext, blob.nonce, aad),
    ];
    for (const result of cases) expect(result).toMatchObject(failed);
  });

  it("never throws on malformed inputs", async () => {
    const key = generateWorkspaceKey();
    const blob = await encryptPayload(key, "x", aad);
    for (const result of [
      await decryptPayload(key, "!!!", blob.nonce, aad),
      await decryptPayload(key, blob.ciphertext, "", aad),
      await decryptPayload("short", blob.ciphertext, blob.nonce, aad),
      await decryptPayload(key, "", blob.nonce, aad),
    ]) {
      expect(result.error?.code).toBe("DECRYPT_FAILED");
    }
  });

  it("builds key-order independent AAD", () => {
    expect(buildRecordAad({ workspaceId: "a", recordType: "b", recordId: "c" })).toBe(
      buildRecordAad({ recordId: "c", recordType: "b", workspaceId: "a" }),
    );
  });
});

describe("Ed25519 signing", () => {
  const payload = { runId: "r1", params: { b: 2, a: 1 }, issuedAt: 1000 };

  it("signs and verifies regardless of key order", async () => {
    const { publicKey, privateKey } = await generateSigningKeypair();
    const signature = await signCanonical(privateKey, payload);
    const reordered = { issuedAt: 1000, params: { a: 1, b: 2 }, runId: "r1" };
    expect(await verifyCanonical(publicKey, reordered, signature)).toBe(true);
  });

  it("rejects tampered payload, wrong public key and tampered signature", async () => {
    const a = await generateSigningKeypair();
    const b = await generateSigningKeypair();
    const signature = await signCanonical(a.privateKey, payload);
    expect(await verifyCanonical(a.publicKey, { ...payload, runId: "r2" }, signature)).toBe(false);
    expect(await verifyCanonical(b.publicKey, payload, signature)).toBe(false);
    expect(await verifyCanonical(a.publicKey, payload, flip(signature))).toBe(false);
  });

  it("returns false (never throws) on malformed input", async () => {
    const { publicKey } = await generateSigningKeypair();
    expect(await verifyCanonical("not a key", payload, "sig")).toBe(false);
    expect(await verifyCanonical(publicKey, payload, "###")).toBe(false);
    expect(await verifyCanonical(publicKey, { n: Number.NaN }, "AAAA")).toBe(false);
    expect(await verifyCanonical(publicKey, payload, "")).toBe(false);
  });
});

describe("X25519 sealed box", () => {
  const context = canonicalJson({ pairingSessionId: "p1", codeHash: "h" });

  it("derives the public key from the stored private key", async () => {
    const pair = await generateExchangeKeypair();
    expect(await deriveExchangePublicKey(pair.privateKey)).toBe(pair.publicKey);
    await expect(deriveExchangePublicKey("garbage")).rejects.toThrow();
  });

  it("roundtrips a workspace key", async () => {
    const recipient = await generateExchangeKeypair();
    const workspaceKey = generateWorkspaceKey();
    const box = await sealWorkspaceKey(recipient.publicKey, workspaceKey, context);
    expect(box.version).toBe(1);
    expect(await openWorkspaceKey(recipient.privateKey, box, context)).toEqual({
      data: workspaceKey,
      error: null,
    });
  });

  it("roundtrips arbitrary payload bytes and uses fresh ephemeral keys", async () => {
    const recipient = await generateExchangeKeypair();
    const bytes = new Uint8Array([9, 8, 7]);
    const one = await sealPayload(recipient.publicKey, bytes, context);
    const two = await sealPayload(recipient.publicKey, bytes, context);
    expect(one.ephemeralPublicKey).not.toBe(two.ephemeralPublicKey);
    expect((await openPayload(recipient.privateKey, one, context)).data).toEqual(bytes);
  });

  it("fails for the wrong recipient", async () => {
    const recipient = await generateExchangeKeypair();
    const stranger = await generateExchangeKeypair();
    const box = await sealWorkspaceKey(recipient.publicKey, generateWorkspaceKey(), context);
    const result = await openWorkspaceKey(stranger.privateKey, box, context);
    expect(result.error?.code).toBe("DECRYPT_FAILED");
    expect(result.data).toBeNull();
  });

  it("fails for the wrong context", async () => {
    const recipient = await generateExchangeKeypair();
    const box = await sealWorkspaceKey(recipient.publicKey, generateWorkspaceKey(), context);
    const result = await openWorkspaceKey(recipient.privateKey, box, context + "x");
    expect(result.error?.code).toBe("DECRYPT_FAILED");
  });

  it("fails for tampered boxes and malformed input without throwing", async () => {
    const recipient = await generateExchangeKeypair();
    const box = await sealWorkspaceKey(recipient.publicKey, generateWorkspaceKey(), context);
    const variants = [
      { ...box, ciphertext: flip(box.ciphertext) },
      { ...box, nonce: flip(box.nonce) },
      { ...box, ephemeralPublicKey: flip(box.ephemeralPublicKey) },
      { ...box, ephemeralPublicKey: "bad" },
    ];
    for (const variant of variants) {
      const result = await openWorkspaceKey(recipient.privateKey, variant, context);
      expect(result.error?.code).toBe("DECRYPT_FAILED");
    }
    expect((await openWorkspaceKey("garbage", box, context)).error?.code).toBe("DECRYPT_FAILED");
  });
});
