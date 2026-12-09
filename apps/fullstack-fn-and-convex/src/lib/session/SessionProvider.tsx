import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { hashToken } from "@dev-mesh/crypto";
import type { DeviceAuth } from "@dev-mesh/domain/repositories";
import { createConvexRuntime, type ConvexRuntime } from "../convexRuntime";
import type { WebControlPlane } from "../control-plane/controlPlane";
import { createDeviceActions, type DeviceActions } from "../services/deviceActions";
import type { WebCredentials } from "../web-keystore/credentials";
import { getBrowserKeyStore } from "../web-keystore/indexedDbStorage";
import type { WebKeyStore } from "../web-keystore/keyStore";
import { ensurePersistentStorage, type PersistenceStatus } from "../web-keystore/persist";
import { SIGNED_OUT_NOTICES, createAuthGuard } from "./authGuard";
import { selfRevokeBestEffort } from "./selfRevoke";
import { browserWipeTargets, wipeLocalState } from "./wipe";

/** How often this browser reports presence; the control plane marks it offline after 2.5x. */
export const HEARTBEAT_MS = 15_000;

export interface ReadySession {
  readonly status: "ready";
  readonly credentials: WebCredentials;
  readonly keyStore: WebKeyStore;
  readonly runtime: ConvexRuntime;
  readonly plane: WebControlPlane;
  readonly auth: DeviceAuth;
  readonly actions: DeviceActions;
}

export type SessionState =
  | { readonly status: "loading" }
  | { readonly status: "unpaired" }
  | { readonly status: "error"; readonly message: string }
  | ReadySession;

interface SessionContextValue {
  readonly state: SessionState;
  readonly persistence: PersistenceStatus | null;
  /** Re-reads the key store, after pairing wrote new credentials. */
  readonly reload: () => void;
  /** Revokes this device best effort, then wipes every trace of the workspace from this browser. */
  readonly signOut: () => Promise<void>;
  /** Why this browser was signed out without being asked (revoked, credentials refused), if it was. */
  readonly signedOutNotice: string | null;
}

const SessionContext = createContext<SessionContextValue | null>(null);

function newSessionId(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 24);
}

export function SessionProvider({ children }: { readonly children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ status: "loading" });
  const [persistence, setPersistence] = useState<PersistenceStatus | null>(null);
  const [generation, setGeneration] = useState(0);
  const [signedOutNotice, setSignedOutNotice] = useState<string | null>(null);
  const runtimeRef = useRef<ConvexRuntime | null>(null);
  /** Set while a person-initiated sign-out runs, so the revoke it causes is not reported as a surprise. */
  const signingOutRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const keyStore = getBrowserKeyStore();
      const credentials = keyStore ? await keyStore.load() : null;
      if (cancelled) return;
      if (keyStore === null || credentials === null) {
        setState({ status: "unpaired" });
        return;
      }
      try {
        const auth = {
          workspaceId: credentials.workspaceId,
          tokenHash: await hashToken(credentials.deviceToken),
        };
        // The guard needs the runtime's plane to probe, and the runtime needs the guard: bind late.
        let onAuthFailure: ((error: { code: string }) => void) | null = null;
        const runtime = createConvexRuntime(credentials.convexUrl, {
          selfDeviceId: credentials.deviceId,
          onAuthFailure: (error) => onAuthFailure?.(error),
        });
        onAuthFailure = createAuthGuard({
          probe: () => runtime.plane.getWorkspace(auth),
          onSignedOut: async (reason) => {
            if (cancelled || signingOutRef.current) return;
            // The control plane no longer accepts this device: nothing left to protect by waiting.
            runtimeRef.current?.close();
            runtimeRef.current = null;
            await wipeLocalState(browserWipeTargets(keyStore));
            setSignedOutNotice(SIGNED_OUT_NOTICES[reason]);
            setState({ status: "unpaired" });
          },
        });
        if (cancelled) {
          runtime.close();
          return;
        }
        runtimeRef.current = runtime;
        setState({
          status: "ready",
          credentials,
          keyStore,
          runtime,
          plane: runtime.plane,
          auth,
          actions: createDeviceActions({ credentials, plane: runtime.plane, keyStore }),
        });
        void ensurePersistentStorage().then((result) => {
          if (!cancelled) setPersistence(result);
        });
      } catch (error) {
        if (!cancelled) {
          setState({
            status: "error",
            message: error instanceof Error ? error.message : "Could not open the workspace.",
          });
        }
      }
    })();
    return () => {
      cancelled = true;
      runtimeRef.current?.close();
      runtimeRef.current = null;
    };
  }, [generation]);

  // Presence: this browser shows as an online node while the app is open.
  useEffect(() => {
    if (state.status !== "ready") return;
    const { plane, auth } = state;
    const sessionId = newSessionId();
    let sessionToken: string | null = null;
    let stopped = false;
    const beat = async () => {
      const result = await plane.heartbeat(auth, sessionId, HEARTBEAT_MS);
      if (!stopped && result.data !== null) sessionToken = result.data.sessionToken;
    };
    void beat();
    const timer = setInterval(() => void beat(), HEARTBEAT_MS);
    const disconnect = () => {
      if (sessionToken !== null) void plane.disconnectPresence(auth, sessionToken);
    };
    window.addEventListener("pagehide", disconnect);
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener("pagehide", disconnect);
      disconnect();
    };
  }, [state]);

  const reload = useCallback(() => {
    setSignedOutNotice(null);
    setState({ status: "loading" });
    setGeneration((value) => value + 1);
  }, []);

  const signOut = useCallback(async () => {
    signingOutRef.current = true;
    try {
      const keyStore = state.status === "ready" ? state.keyStore : getBrowserKeyStore();
      // Close the door behind this browser first, but never let that keep the wipe waiting long.
      if (state.status === "ready") {
        await selfRevokeBestEffort(state.plane, state.auth, state.credentials.deviceId);
      }
      runtimeRef.current?.close();
      runtimeRef.current = null;
      if (keyStore) await wipeLocalState(browserWipeTargets(keyStore));
      setSignedOutNotice(null);
      setState({ status: "unpaired" });
    } finally {
      signingOutRef.current = false;
    }
  }, [state]);

  const value = useMemo(
    () => ({ state, persistence, reload, signOut, signedOutNotice }),
    [state, persistence, reload, signOut, signedOutNotice],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (value === null) throw new Error("useSession must be used inside <SessionProvider>.");
  return value;
}
