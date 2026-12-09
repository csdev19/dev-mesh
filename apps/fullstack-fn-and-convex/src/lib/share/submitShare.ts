import { sendInboxItem, type AppResult, type SendInboxItemOutput } from "@dev-mesh/application";
import type { IInboxPort } from "@dev-mesh/domain/repositories";
import { toLocalCredentials, type WebCredentials } from "../web-keystore/credentials";
import { decideSend, type ShareAnalysis } from "./analyzeShare";

export interface SubmitShareInput {
  readonly credentials: WebCredentials;
  readonly analysis: ShareAnalysis;
  /** The human confirmed sending content the scanner flagged. */
  readonly confirmed: boolean;
  /** Stable per share screen, so a retried tap does not duplicate the item. */
  readonly itemId: string;
  readonly inbox: IInboxPort;
  readonly now?: () => number;
}

export type SubmitShareResult =
  | { readonly status: "sent"; readonly output: SendInboxItemOutput }
  | { readonly status: "needs_confirmation"; readonly matches: readonly string[] }
  | { readonly status: "failed"; readonly code: string; readonly message: string };

/**
 * One tap: guard, then `sendInboxItem` (classify, scan, encrypt with the
 * workspace key, post). The web client sends as a `guest`: an explicit,
 * manual send, which the control plane accepts from any non-revoked device.
 */
export async function submitShare(input: SubmitShareInput): Promise<SubmitShareResult> {
  const decision = decideSend(input.analysis, input.confirmed);
  if (decision.action === "confirm") {
    return { status: "needs_confirmation", matches: decision.matches };
  }
  const result: AppResult<SendInboxItemOutput> = await sendInboxItem(
    { inbox: input.inbox, ...(input.now ? { now: input.now } : {}) },
    {
      credentials: toLocalCredentials(input.credentials),
      text: input.analysis.text,
      ...(input.analysis.title ? { title: input.analysis.title } : {}),
      sourceHost: "web-share",
      confirmed: decision.confirmed,
      itemId: input.itemId,
    },
  );
  if (result.error !== null) {
    return { status: "failed", code: result.error.code, message: result.error.message };
  }
  return { status: "sent", output: result.data };
}
