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

const styles = stylex.create({
  lead: { margin: 0, fontSize: tokens.fontSizeCaption, color: "var(--muted-foreground)" },
  host: {
    margin: 0,
    textAlign: "center",
    fontFamily: tokens.fontMono,
    fontSize: "1.25rem",
    fontWeight: tokens.fontWeightSemibold,
    overflowWrap: "anywhere",
  },
});

/**
 * Shown before an invite (QR or link) that names a backend this browser does not
 * know is used. The host is the whole point: a person must see where they are
 * about to connect, and say so, before any request goes there.
 */
export function BackendConfirm({
  host,
  onConfirm,
  onCancel,
}: {
  readonly host: string;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Confirm the backend</CardTitle>
        <CardDescription>
          This invite wants to connect this browser to a backend it does not know yet. Only continue
          if you recognise it: that server sees the pairing traffic.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <p {...stylex.props(styles.lead)}>You are joining the backend at</p>
        <p aria-label="Backend host" {...stylex.props(styles.host)}>
          {host}
        </p>
      </CardContent>
      <CardFooter>
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button onClick={onConfirm}>Join this backend</Button>
      </CardFooter>
    </Card>
  );
}
