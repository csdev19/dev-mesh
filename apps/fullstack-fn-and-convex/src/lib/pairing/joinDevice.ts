import {
  claimApproval,
  submitJoin,
  type AppResult,
  type ClaimApprovalOutput,
  type DeviceProfile,
  type PendingJoin,
} from "@dev-mesh/application";
import type { WebControlPlane } from "../control-plane/controlPlane";
import type { WebKeyStore } from "../web-keystore/keyStore";
import { asCredentialStore, asTrustStore } from "../web-keystore/portAdapters";
import type { PairInput } from "./parsePairInput";

/**
 * Joining side, step 1: register this browser's fresh keys with the control
 * plane under the code. The result carries the 4-digit SAS to show, and holds
 * private keys: keep it in memory only, never persist or log it.
 */
export function startJoin(
  plane: WebControlPlane,
  input: PairInput,
  device: DeviceProfile,
): Promise<AppResult<PendingJoin>> {
  return submitJoin(
    { pairing: plane },
    { codeOrUri: input.code, convexUrl: input.convexUrl, device },
  );
}

/** A `sleep` that rejects when the person leaves the screen, which stops the poll. */
export function abortableSleep(signal: AbortSignal): (ms: number) => Promise<void> {
  return (ms) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * Joining side, step 2: wait for the owner, verify its signature against the key
 * the SAS covered, open the sealed bundle, and store the credentials plus the
 * owner pin in the browser key store. The same `claimApproval` the CLI runs.
 */
export async function finishJoin(options: {
  readonly plane: WebControlPlane;
  readonly keyStore: WebKeyStore;
  readonly join: PendingJoin;
  readonly signal: AbortSignal;
}): Promise<AppResult<ClaimApprovalOutput>> {
  const { plane, keyStore, join, signal } = options;
  try {
    return await claimApproval(
      {
        workspaces: plane,
        pairing: plane,
        credentials: asCredentialStore(keyStore),
        trust: asTrustStore(keyStore),
        sleep: abortableSleep(signal),
      },
      { join },
    );
  } catch {
    // Only the abortable sleep throws: the person left before the owner decided.
    return { data: null, error: { code: "INVALID_INPUT", message: "Pairing was cancelled." } };
  }
}
