import { z } from "zod";
import { Base64UrlSchema, ConvexUrlSchema, CreateDeviceInputSchema } from "./device";

export const PairingStatusSchema = z.enum(["open", "pending", "approved", "cancelled", "expired"]);
export type PairingStatus = z.infer<typeof PairingStatusSchema>;

/** Crockford Base32 alphabet: no I, L, O, U. */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Normalized pairing code: `XXXX-XXXX`, uppercase Crockford Base32. */
export const PairingCodeSchema = z
  .string()
  .regex(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/, "Expected XXXX-XXXX Crockford Base32");
export type PairingCode = z.infer<typeof PairingCodeSchema>;

/**
 * Normalizes human input to `XXXX-XXXX`: trims, uppercases, drops separators,
 * and applies the Crockford aliases (I/L -> 1, O -> 0). Returns null when the
 * result is not a valid code.
 */
export function normalizePairingCode(raw: string): PairingCode | null {
  const compact = raw.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
  if (compact.length !== 8 || [...compact].some((ch) => !CROCKFORD.includes(ch))) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

/** Lenient entry point for user input: normalizes, then validates. */
export const PairingCodeInputSchema = z
  .string()
  .transform((raw, ctx) => {
    const code = normalizePairingCode(raw);
    if (code === null) {
      ctx.addIssue({ code: "custom", message: "Invalid pairing code" });
      return z.NEVER;
    }
    return code;
  })
  .pipe(PairingCodeSchema);

/** 4-digit visual short authentication string shown on both devices. */
export const SasCodeSchema = z.string().regex(/^\d{4}$/, "Expected 4 digits");

/**
 * A device waiting for owner approval (populated on `submitRequest`). It
 * carries no SAS: each side derives the digits locally from the whole record,
 * so a stored value would be server-controlled data with no authority.
 */
export const PendingDeviceSchema = CreateDeviceInputSchema.extend({
  exchangePublicKey: Base64UrlSchema,
});
export type PendingDevice = z.infer<typeof PendingDeviceSchema>;

/** Version of the invite payload carried by the QR / join link. */
export const PAIRING_INVITE_VERSION = 1;

/** Payload of the `devmesh://join` invite: `{ convexUrl, code, version }`. */
export const PairingInvitePayloadSchema = z.object({
  convexUrl: ConvexUrlSchema,
  code: PairingCodeSchema,
  version: z.literal(PAIRING_INVITE_VERSION),
});
export type PairingInvitePayload = z.infer<typeof PairingInvitePayloadSchema>;
