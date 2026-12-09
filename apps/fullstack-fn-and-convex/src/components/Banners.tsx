import { useState } from "react";
import * as stylex from "@stylexjs/stylex";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import { Alert, AlertDescription, AlertTitle, Button } from "@dev-mesh/web-ui";
import type { DeviceRole } from "@dev-mesh/domain/schemas";
import { ROLE_DESCRIPTION, ROLE_LABEL } from "@/lib/roles/gating";

const styles = stylex.create({
  row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: tokens.space3 },
  text: { flexGrow: 1, minWidth: "14rem" },
});

/**
 * Shown to a guest session at all times: it says what this browser can and
 * cannot do, and offers the one way out. Signing out wipes the keys from this
 * browser, so a shared or borrowed phone does not keep workspace access.
 */
export function GuestBanner({
  role,
  onSignOut,
}: {
  readonly role: DeviceRole;
  readonly onSignOut: () => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  if (role !== "guest") return null;
  return (
    <Alert role="status" aria-label="Guest session">
      <AlertTitle>{ROLE_LABEL.guest} session</AlertTitle>
      <AlertDescription>
        <div {...stylex.props(styles.row)}>
          <span {...stylex.props(styles.text)}>
            {ROLE_DESCRIPTION.guest} Sign out to remove the keys from this browser.
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onSignOut();
              } finally {
                setBusy(false);
              }
            }}
          >
            Sign out
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

/** The browser would not promise to keep the device key; it can lose it under storage pressure. */
export function PersistenceBanner({ message }: { readonly message: string | null }) {
  if (message === null) return null;
  return (
    <Alert role="status" aria-label="Storage warning">
      <AlertTitle>Keys may not survive</AlertTitle>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

/** A newer workspace key is waiting for this device. Until it is synced, newer items cannot be opened. */
export function KeySyncBanner({
  keyVersion,
  onSync,
  error,
}: {
  readonly keyVersion: number | null;
  readonly onSync: () => Promise<void> | void;
  readonly error: string | null;
}) {
  const [busy, setBusy] = useState(false);
  if (keyVersion === null) return null;
  return (
    <Alert role="status" aria-label="Key update">
      <AlertTitle>New workspace key available</AlertTitle>
      <AlertDescription>
        <div {...stylex.props(styles.row)}>
          <span {...stylex.props(styles.text)}>
            An owner rotated the workspace key (version {keyVersion}). Sync it to read newer inbox
            items.
            {error !== null && ` ${error}`}
          </span>
          <Button
            size="sm"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onSync();
              } finally {
                setBusy(false);
              }
            }}
          >
            Sync key
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}
