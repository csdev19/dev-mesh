import { Alert, AlertDescription, AlertTitle } from "@dev-mesh/web-ui";

/** Why this browser lost its credentials on its own; absent after a normal sign-out. */
export function SignedOutNotice({ message }: { readonly message: string | null }) {
  if (message === null) return null;
  return (
    <Alert variant="destructive" role="alert">
      <AlertTitle>Signed out</AlertTitle>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}
