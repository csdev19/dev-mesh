// The browser key store: credentials (role, workspace key, device token, signing key),
// owner-pinned trust data, `navigator.storage.persist()` and the full sign-out wipe.
export {
  STORED_SCHEMA_VERSION,
  WEB_DEVICE_NAME,
  WebCredentialsSchema,
  migrateStoredRecord,
  toLocalCredentials,
  type WebCredentials,
} from "./web-keystore/credentials";
export { getBrowserKeyStore } from "./web-keystore/indexedDbStorage";
export { createMemoryStorage, createWebKeyStore, type WebKeyStore } from "./web-keystore/keyStore";
export {
  ensurePersistentStorage,
  persistenceWarning,
  type PersistenceStatus,
} from "./web-keystore/persist";
export { asCredentialStore, asTrustStore } from "./web-keystore/portAdapters";
