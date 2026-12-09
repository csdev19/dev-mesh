import { useEffect, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import * as stylex from "@stylexjs/stylex";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import { Alert, AlertDescription, AlertTitle, Button } from "@dev-mesh/web-ui";
import { persistenceWarning } from "@/lib/web-keystore/persist";
import { useSession } from "@/lib/session/SessionProvider";
import { GuestBanner, KeySyncBanner, PersistenceBanner } from "./Banners";

const styles = stylex.create({
  shell: { minHeight: "100svh", display: "flex", flexDirection: "column" },
  header: {
    position: "sticky",
    top: 0,
    zIndex: 10,
    display: "flex",
    alignItems: "center",
    gap: tokens.space4,
    paddingInline: tokens.space4,
    paddingBlock: tokens.space2,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: "var(--border)",
    backgroundColor: "var(--background)",
  },
  brand: {
    fontFamily: tokens.fontMono,
    fontWeight: tokens.fontWeightSemibold,
    fontSize: tokens.fontSizeBody,
    color: "var(--foreground)",
    textDecoration: "none",
  },
  nav: {
    display: "flex",
    gap: tokens.space1,
    marginLeft: "auto",
    minWidth: 0,
    overflowX: "auto",
  },
  link: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    minHeight: "2.25rem",
    paddingInline: tokens.space3,
    borderRadius: tokens.radiusControl,
    fontSize: tokens.fontSizeBodySm,
    color: "var(--muted-foreground)",
    textDecoration: "none",
  },
  main: {
    flexGrow: 1,
    width: "100%",
    maxWidth: "72rem",
    marginInline: "auto",
    paddingInline: tokens.space4,
    paddingBlock: tokens.space4,
    display: "flex",
    flexDirection: "column",
    gap: tokens.space3,
  },
});

const NAV = [
  { to: "/", label: "Nodes" },
  { to: "/inbox", label: "Inbox" },
  { to: "/actions", label: "Actions" },
  { to: "/sessions", label: "Sessions" },
  { to: "/previews", label: "Previews" },
  { to: "/pair", label: "Pair" },
] as const;

const activeLink = { color: "var(--foreground)", backgroundColor: "var(--muted)" };

/** How often to look for a rotated workspace key waiting for this device. */
const KEY_POLL_MS = 60_000;

/** Header, navigation and the standing banners every signed-in screen shares. */
export function AppShell({ children }: { readonly children: ReactNode }) {
  const { state, persistence, signOut, reload } = useSession();
  const [pendingKey, setPendingKey] = useState<number | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  useEffect(() => {
    if (state.status !== "ready") return;
    let cancelled = false;
    const look = async () => {
      const pending = await state.plane.getPendingWorkspaceKey(state.auth);
      if (cancelled || pending.error !== null) return;
      const version = pending.data?.keyVersion ?? null;
      setPendingKey(version !== null && version > state.credentials.keyVersion ? version : null);
    };
    void look();
    const timer = setInterval(() => void look(), KEY_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [state]);

  return (
    <div {...stylex.props(styles.shell)}>
      <header {...stylex.props(styles.header)}>
        <Link to="/" {...stylex.props(styles.brand)}>
          dev-mesh
        </Link>
        <nav aria-label="Main" {...stylex.props(styles.nav)}>
          {NAV.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              activeOptions={{ exact: true }}
              activeProps={{ style: activeLink, "aria-current": "page" }}
              {...stylex.props(styles.link)}
            >
              {item.label}
            </Link>
          ))}
        </nav>
      </header>
      <main {...stylex.props(styles.main)}>
        {state.status === "ready" && (
          <>
            <GuestBanner role={state.credentials.role} onSignOut={signOut} />
            <PersistenceBanner
              message={persistence === null ? null : persistenceWarning(persistence)}
            />
            <KeySyncBanner
              keyVersion={pendingKey}
              error={syncError}
              onSync={async () => {
                setSyncError(null);
                const result = await state.actions.syncKey();
                if (result.error) setSyncError(result.error.message);
                else {
                  setPendingKey(null);
                  reload();
                }
              }}
            />
          </>
        )}
        {state.status === "error" && (
          <Alert variant="destructive">
            <AlertTitle>Could not open this workspace</AlertTitle>
            <AlertDescription>
              {state.message}{" "}
              <Button size="sm" variant="outline" onClick={() => void signOut()}>
                Sign out and re-pair
              </Button>
            </AlertDescription>
          </Alert>
        )}
        {children}
      </main>
    </div>
  );
}
