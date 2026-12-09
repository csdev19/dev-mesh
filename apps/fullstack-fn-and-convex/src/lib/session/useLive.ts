import { useEffect, useMemo, useState } from "react";
import type { MeshError } from "@dev-mesh/domain/errors";
import type { ActionRecord, ActionRun } from "@dev-mesh/domain/schemas";
import type { AppError, InboxItemView } from "@dev-mesh/application";
import type {
  DeviceWithTelemetry,
  DirectoryPreview,
  DirectorySession,
  PresenceEntry,
} from "../control-plane/controlPlane";
import type { ReadySession } from "./SessionProvider";

export interface Live<T> {
  readonly data: T | null;
  readonly error: AppError | null;
  readonly loading: boolean;
}

const INITIAL: Live<never> = { data: null, error: null, loading: true };

/**
 * Binds a live subscription to component state. The subscription is opened once
 * per `session`, torn down on unmount, and a failed update keeps the last good
 * data so a blip does not blank the screen.
 */
function useSubscription<T>(
  session: ReadySession,
  open: (
    session: ReadySession,
    listener: (result: { data: T; error: null } | { data: null; error: MeshError }) => void,
  ) => () => void,
): Live<T> {
  const [live, setLive] = useState<Live<T>>(INITIAL);
  useEffect(() => {
    setLive(INITIAL);
    return open(session, (result) =>
      setLive((previous) =>
        result.error === null
          ? { data: result.data, error: null, loading: false }
          : { data: previous.data, error: result.error, loading: false },
      ),
    );
    // `open` is a module-level function, so only the session identity matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);
  return live;
}

export const useDevices = (session: ReadySession): Live<DeviceWithTelemetry[]> =>
  useSubscription(session, (s, listener) => s.plane.watchDevices(s.auth, listener));

export const usePresence = (session: ReadySession): Live<PresenceEntry[]> =>
  useSubscription(session, (s, listener) => s.plane.watchPresence(s.auth, listener));

/** The tmux session directory. Rows go stale with time, so views filter them against a clock. */
export const useSessions = (session: ReadySession): Live<DirectorySession[]> =>
  useSubscription(session, (s, listener) => s.plane.watchSessions(s.auth, listener));

/** The web preview directory. Same staleness rule as {@link useSessions}. */
export const usePreviews = (session: ReadySession): Live<DirectoryPreview[]> =>
  useSubscription(session, (s, listener) => s.plane.watchPreviews(s.auth, listener));

export const useActions = (session: ReadySession): Live<ActionRecord[]> =>
  useSubscription(session, (s, listener) => s.plane.watchActions(s.auth, listener));

/** How many of the workspace's newest runs the Actions screen follows (the API caps a page at 50). */
export const RECENT_RUNS_LIMIT = 50;

/** The workspace's newest runs, live: a run moves queued, running, finished as the host reports. */
export const useRecentRuns = (session: ReadySession): Live<ActionRun[]> =>
  useSubscription<ActionRun[]>(session, (s, listener) =>
    s.plane.watchRecentRuns(s.auth, { limit: RECENT_RUNS_LIMIT }, (result) =>
      listener(
        result.error === null
          ? { data: [...result.data.runs], error: null }
          : { data: null, error: result.error },
      ),
    ),
  );

/**
 * The inbox, decrypted on this device. The control plane only ever sends
 * ciphertext; every page the subscription delivers is opened locally by the
 * same `listInboxItems` use case the CLI runs.
 */
export function useInbox(session: ReadySession): Live<InboxItemView[]> {
  const [live, setLive] = useState<Live<InboxItemView[]>>(INITIAL);
  useEffect(() => {
    let cancelled = false;
    setLive(INITIAL);
    const stop = session.plane.watchInbox(session.auth, { limit: 100 }, (result) => {
      if (result.error !== null) {
        setLive((previous) => ({ data: previous.data, error: result.error, loading: false }));
        return;
      }
      void session.actions.decryptInbox(result.data).then((decrypted) => {
        if (cancelled) return;
        setLive((previous) =>
          decrypted.error === null
            ? { data: [...decrypted.data.items], error: null, loading: false }
            : { data: previous.data, error: decrypted.error, loading: false },
        );
      });
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [session]);
  return live;
}

/** `deviceId -> name`, for "from goodspeed" labels. */
export function useDeviceNames(
  devices: readonly DeviceWithTelemetry[] | null,
): Map<string, string> {
  return useMemo(
    () => new Map((devices ?? []).map(({ device }) => [device.id, device.name])),
    [devices],
  );
}
