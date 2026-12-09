import { signKeyFingerprint } from "@dev-mesh/crypto";
import type { ParsedArgs } from "../args";
import type { CliContext } from "../context";
import {
  EXIT_FAILURE,
  EXIT_OK,
  deviceAuth,
  openSession,
  reportError,
  sanitizeInline,
  trustStore,
  usageError,
} from "./common";
import { isYes } from "./pair";

/**
 * `dev-mesh trust <deviceId>`: pin another OWNER device's signing key on this
 * machine, so runs it signs are accepted here.
 *
 * A runner pins only the owner it paired with. A workspace can have a second
 * owner device (paired later by the first owner), and the control plane alone
 * must never be able to add a signer. So the human compares the fingerprint
 * out-of-band (it is shown on the other device by `dev-mesh devices` and in the
 * web Nodes view) and confirms; only then is the key pinned.
 */
export async function trustCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const deviceId = args.positionals[0];
  if (deviceId === undefined || args.positionals.length > 1) {
    return usageError(ctx, "usage: dev-mesh trust <deviceId>");
  }
  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const { credentials, plane } = session;

  const devices = await plane.listDevices(await deviceAuth(credentials));
  if (devices.error) return reportError(ctx, devices.error);
  const device = devices.data.find((candidate) => candidate.id === deviceId);
  const shownId = sanitizeInline(deviceId.slice(0, 64));
  if (device === undefined) {
    ctx.io.err(`error: no device ${shownId} in this workspace. See \`dev-mesh devices\`.`);
    return EXIT_FAILURE;
  }
  if (device.id === credentials.deviceId) {
    ctx.io.err("error: that is this device; its own key is always trusted here.");
    return EXIT_FAILURE;
  }
  if (device.revokedAt !== undefined) {
    ctx.io.err(`error: device ${shownId} is revoked and cannot be trusted.`);
    return EXIT_FAILURE;
  }
  if (device.role !== "owner") {
    ctx.io.err(
      `error: device ${shownId} is a ${sanitizeInline(device.role)}, not an owner; only owner keys are pinned to sign runs.`,
    );
    return EXIT_FAILURE;
  }

  const store = trustStore(ctx);
  const pinned = await store.get(device.id);
  const fingerprint = await signKeyFingerprint(device.signPublicKey);
  if (pinned !== null && pinned.signPublicKey === device.signPublicKey) {
    ctx.io.out(
      `Device ${shownId} (${sanitizeInline(device.name)}) is already trusted here. Fingerprint ${fingerprint}.`,
    );
    return EXIT_OK;
  }

  ctx.io.out(`Owner device ${shownId}`);
  ctx.io.out(`  name         ${JSON.stringify(sanitizeInline(device.name))}`);
  ctx.io.out(`  platform     ${sanitizeInline(device.platform)}`);
  ctx.io.out(`  fingerprint  ${fingerprint}`);
  if (pinned !== null) {
    ctx.io.out(
      `  WARNING: a different key (${await signKeyFingerprint(pinned.signPublicKey)}) is pinned for this id. Confirming replaces it.`,
    );
  }
  ctx.io.out(
    "Compare this fingerprint with the one shown on that device itself (`dev-mesh devices` or the web Nodes view), over a channel you trust, not through this mesh.",
  );
  const answer = await ctx.io.prompt(
    "Does it match? Trust this device to sign runs on this machine? [y/N] ",
  );
  if (!isYes(answer)) {
    ctx.io.out("Not trusted; nothing changed.");
    return EXIT_FAILURE;
  }

  await store.pin({
    deviceId: device.id,
    name: device.name,
    role: "owner",
    signPublicKey: device.signPublicKey,
    ...(device.exchangePublicKey !== undefined
      ? { exchangePublicKey: device.exchangePublicKey }
      : {}),
  });
  ctx.io.out(`Trusted ${shownId}. Runs it signs are accepted on this machine from now on.`);
  return EXIT_OK;
}
