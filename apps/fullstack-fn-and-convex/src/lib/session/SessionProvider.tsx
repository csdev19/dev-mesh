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
  /** Wipes every trace of the workspace from this browser. */
  readonly signOut: () => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

function newSessionId(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 24);
}

export function SessionProvider({ children }: { readonly children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ status: "loading" });
  const [persistence, setPersistence] = useState<PersistenceStatus | null>(null);
  const [generation, setGeneration] = useState(0);
  const runtimeRef = useRef<ConvexRuntime | null>(null);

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
        const runtime = createConvexRuntime(credentials.convexUrl, {
          selfDeviceId: credentials.deviceId,
        });
        const auth = {
          workspaceId: credentials.workspaceId,
          tokenHash: await hashToken(credentials.deviceToken),
        };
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
    setState({ status: "loading" });
    setGeneration((value) => value + 1);
  }, []);

  const signOut = useCallback(async () => {
    const keyStore = state.status === "ready" ? state.keyStore : getBrowserKeyStore();
    runtimeRef.current?.close();
    runtimeRef.current = null;
    if (keyStore) await wipeLocalState(browserWipeTargets(keyStore));
    setState({ status: "unpaired" });
  }, [state]);

  const value = useMemo(
    () => ({ state, persistence, reload, signOut }),
    [state, persistence, reload, signOut],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (value === null) throw new Error("useSession must be used inside <SessionProvider>.");
  return value;
}
