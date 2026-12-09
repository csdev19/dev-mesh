import { signCanonical, verifyCanonical, type SealedBox } from "@dev-mesh/crypto";
import { Base64UrlSchema } from "@dev-mesh/domain/schemas";
import { z } from "zod";

/**
 * What the control plane stores in `encryptedWorkspaceKey`: a sealed box
 * wrapped in an owner signature. A sealed box alone only proves that someone
 * knew the recipient's public key, and Convex knows every public key, so the
 * receiver must also verify who sealed it before adopting the key inside.
 */
export const SignedEnvelopeSchema = z.object({
  v: z.literal(1),
  /** Stops an envelope of one flow from being replayed in the other. */
  purpose: z.enum(["pairing-approval", "workspace-key-rotation"]),
  /** Same string that is bound into the sealed box key derivation and AAD. */
  context: z.string().min(1),
  keyVersion: z.number().int().positive(),
  /** Device whose pinned signing key must verify `signature`. */
  signerDeviceId: z.string().min(1),
  /** The exact key the box was sealed to; the receiver checks it is its own. */
  recipientExchangePublicKey: Base64UrlSchema,
  box: z.object({
    version: z.literal(1),
    ephemeralPublicKey: Base64UrlSchema,
    nonce: Base64UrlSchema,
    ciphertext: Base64UrlSchema,
  }),
  signature: Base64UrlSchema,
});
export type SignedEnvelope = z.infer<typeof SignedEnvelopeSchema>;
export type EnvelopeBody = Omit<SignedEnvelope, "signature">;

export async function signEnvelope(
  signPrivateKey: string,
  body: Omit<EnvelopeBody, "v" | "box"> & { box: SealedBox },
): Promise<SignedEnvelope> {
  const unsigned: EnvelopeBody = { ...body, v: 1 };
  return { ...unsigned, signature: await signCanonical(signPrivateKey, unsigned) };
}

/** True when `signature` covers every other field under `signerPublicKey`. */
export function verifyEnvelope(
  envelope: SignedEnvelope,
  signerPublicKey: string,
): Promise<boolean> {
  const { signature, ...body } = envelope;
  return verifyCanonical(signerPublicKey, body, signature);
}

export function serializeEnvelope(envelope: SignedEnvelope): string {
  return JSON.stringify(envelope);
}

export function parseEnvelope(raw: string): SignedEnvelope | null {
  try {
    const parsed = SignedEnvelopeSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
