import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import * as stylex from "@stylexjs/stylex";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@dev-mesh/web-ui";
import { useSession, type ReadySession } from "@/lib/session/SessionProvider";
import { SignedOutNotice } from "./SignedOutNotice";

const styles = stylex.create({
  muted: { margin: 0, fontSize: tokens.fontSizeBodySm, color: "var(--muted-foreground)" },
});

/**
 * Renders `children` with the ready session, or the right stand-in: a loading
 * line on the server and before the key store is read, a pairing prompt when
 * this browser holds no credentials.
 */
export function SessionGate({
  children,
}: {
  readonly children: (session: ReadySession) => ReactNode;
}) {
  const { state, signedOutNotice } = useSession();
  if (state.status === "loading")
    return <p {...stylex.props(styles.muted)}>Opening workspace...</p>;
  if (state.status === "unpaired") {
    return (
      <>
        <SignedOutNotice message={signedOutNotice} />
        <Card>
          <CardHeader>
            <CardTitle>Pair this browser</CardTitle>
            <CardDescription>
              This browser is not linked to a Dev Mesh workspace. Pair it with a code from a device
              that already belongs to your workspace.
            </CardDescription>
          </CardHeader>
          <CardContent />
          <CardFooter>
            <Button render={<Link to="/pair" />}>Pair this browser</Button>
          </CardFooter>
        </Card>
      </>
    );
  }
  if (state.status === "error") return null;
  return <>{children(state)}</>;
}
