import { createMeshError, isMeshErrorCode, type MeshError } from "@dev-mesh/domain/errors";
import type { ICredentialStore, ITrustStore } from "@dev-mesh/domain/repositories";
import type { LocalCredentials } from "@dev-mesh/domain/schemas";
import { toLocalCredentials } from "./credentials";
import type { WebKeyStore } from "./keyStore";

/** `convex-api` also answers `INVALID_ARGUMENT` and `CONFLICT`, which the domain union does not name. */
export function toMeshError(code: string, message: string): MeshError {
  return isMeshErrorCode(code) ? createMeshError(code, message) : ({ code, message } as MeshError);
}

/**
 * The application use cases save credentials through `ICredentialStore`
 * (`claimApproval` after a join, `rotateWorkspaceKey` after a rotation). This is
 * the browser implementation, over the same store the rest of the app reads.
 */
export function asCredentialStore(store: WebKeyStore): ICredentialStore {
  return {
    async load() {
      const credentials = await store.load();
      return { data: credentials === null ? null : toLocalCredentials(credentials), error: null };
    },
    async save(credentials: LocalCredentials) {
      const saved = await store.save(credentials);
      return saved.error === null
        ? { data: undefined, error: null }
        : { data: null, error: toMeshError(saved.error.code, saved.error.message) };
    },
    async clear() {
      await store.clear();
      return { data: undefined, error: null };
    },
  };
}

/** Owner-pinned keys, in the browser's store: written only by a human-verified pairing. */
export function asTrustStore(store: WebKeyStore): ITrustStore {
  return {
    get: (deviceId) => store.getPin(deviceId),
    async pin(device) {
      const result = await store.pin(device);
      if (result.error !== null) throw new Error(result.error.message);
    },
  };
}
