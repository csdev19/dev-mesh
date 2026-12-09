export type SignedOutReason = "revoked" | "unauthorized";

/** What the person is told after the browser dropped its credentials on its own. */
export const SIGNED_OUT_NOTICES: Readonly<Record<SignedOutReason, string>> = {
  revoked:
    "This device was revoked from the workspace. Its keys were removed from this browser; pair it again to rejoin.",
  unauthorized:
    "The workspace no longer accepts this device's credentials. They were removed from this browser; pair it again to rejoin.",
};

export interface AuthGuardOptions {
  /** A cheap authenticated call (any role may make it). Its error, if any, is the verdict. */
  readonly probe: () => Promise<{ readonly error: { readonly code: string } | null }>;
  /** Wipes local credentials and moves the app to the signed-out state. */
  readonly onSignedOut: (reason: SignedOutReason) => void | Promise<void>;
}

/**
 * Decides when a control-plane failure means "this device is gone".
 *
 * `DEVICE_REVOKED` is unambiguous. `UNAUTHORIZED` is not: the control plane also
 * uses it for a role that may not make a call (a guest asking for an owner-only
 * action), and that must never cost a person their credentials. So an
 * `UNAUTHORIZED` is confirmed with a probe that every active device may make; only
 * a probe that fails the same way ends the session. A network failure never does.
 * The guard fires at most once.
 */
export function createAuthGuard(options: AuthGuardOptions): (error: { code: string }) => void {
  let finished = false;
  let probing = false;

  const finish = async (reason: SignedOutReason) => {
    if (finished) return;
    finished = true;
    await options.onSignedOut(reason);
  };

  return (error) => {
    if (finished) return;
    if (error.code === "DEVICE_REVOKED") {
      void finish("revoked");
      return;
    }
    if (error.code !== "UNAUTHORIZED" || probing) return;
    probing = true;
    void (async () => {
      try {
        const verdict = (await options.probe()).error;
        if (verdict?.code === "DEVICE_REVOKED") await finish("revoked");
        else if (verdict?.code === "UNAUTHORIZED") await finish("unauthorized");
      } catch {
        // The probe could not run: stay signed in; the next failure asks again.
      } finally {
        probing = false;
      }
    })();
  };
}
