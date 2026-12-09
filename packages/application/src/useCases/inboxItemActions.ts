import type { IInboxPort } from "@dev-mesh/domain/repositories";
import type { LocalCredentials } from "@dev-mesh/domain/schemas";
import { authOf, fail, invalid, ok, type AppResult } from "./shared";

export interface InboxItemActionDeps {
  readonly inbox: IInboxPort;
}

export interface InboxItemActionInput {
  readonly credentials: LocalCredentials;
  readonly itemId: string;
}

/** Owner or source device. A pinned item is never auto-deleted at `expiresAt`. */
export async function toggleInboxItemPin(
  deps: InboxItemActionDeps,
  input: InboxItemActionInput,
): Promise<AppResult<null>> {
  if (input.itemId === "") return invalid("itemId is required");
  const result = await deps.inbox.togglePin(await authOf(input.credentials), input.itemId);
  return result.error ? fail(result.error) : ok(null);
}

/** Owner or source device. */
export async function removeInboxItem(
  deps: InboxItemActionDeps,
  input: InboxItemActionInput,
): Promise<AppResult<null>> {
  if (input.itemId === "") return invalid("itemId is required");
  const result = await deps.inbox.remove(await authOf(input.credentials), input.itemId);
  return result.error ? fail(result.error) : ok(null);
}
