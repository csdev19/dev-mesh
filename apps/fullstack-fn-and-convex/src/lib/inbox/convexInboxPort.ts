import { makeFunctionReference } from "convex/server";
import { createMeshError, isMeshErrorCode, type MeshError } from "@dev-mesh/domain/errors";
import type {
  DeviceAuth,
  IInboxPort,
  InboxPage,
  ListInboxItemsInput,
  MeshResult,
  SendInboxItemInput,
  SentInboxItem,
} from "@dev-mesh/domain/repositories";
import { InboxItemRecordSchema } from "@dev-mesh/domain/schemas";
import { z } from "zod";

/** The surface of a Convex client the adapter needs; `ConvexHttpClient` satisfies it. */
export interface ConvexLike {
  query(
    ref: ReturnType<typeof makeFunctionReference<"query">>,
    args: Record<string, unknown>,
  ): Promise<unknown>;
  mutation(
    ref: ReturnType<typeof makeFunctionReference<"mutation">>,
    args: Record<string, unknown>,
  ): Promise<unknown>;
}

const api = {
  send: makeFunctionReference<"mutation">("inboxItems:send"),
  list: makeFunctionReference<"query">("inboxItems:list"),
  togglePin: makeFunctionReference<"mutation">("inboxItems:togglePin"),
  remove: makeFunctionReference<"mutation">("inboxItems:remove"),
} as const;

type ApiErrorLike = { readonly code: string; readonly message: string };

function toMeshError(error: ApiErrorLike): MeshError {
  return isMeshErrorCode(error.code)
    ? createMeshError(error.code, error.message)
    : (error as MeshError);
}

const malformed = (what: string): MeshError =>
  toMeshError({ code: "INVALID_ARGUMENT", message: `Unexpected ${what} from the control plane.` });

const SentSchema = z.object({ id: z.string().min(1), expiresAt: z.number().optional() });
const PageSchema = z.object({
  items: z.array(InboxItemRecordSchema),
  nextCursor: z.string().optional(),
});

/** Drops `undefined` fields: Convex rejects them in arguments. */
function defined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/**
 * Unwraps the `{ data, error }` envelope every `convex-api` function returns
 * into a domain `Result`. A payload that fails `parse` is reported as a
 * malformed response, never trusted. A transport failure (offline, DNS) comes
 * back as a `Result` error too, so callers handle one shape.
 */
async function call<T>(
  request: () => Promise<unknown>,
  parse: (data: unknown) => T | null,
  what: string,
): MeshResult<T> {
  let envelope: unknown;
  try {
    envelope = await request();
  } catch (error) {
    return {
      data: null,
      error: toMeshError({
        code: "INVALID_ARGUMENT",
        message: error instanceof Error ? `Network error: ${error.message}` : "Network error.",
      }),
    };
  }
  if (envelope === null || typeof envelope !== "object" || !("error" in envelope)) {
    return { data: null, error: malformed(what) };
  }
  const { data, error } = envelope as { data: unknown; error: ApiErrorLike | null };
  if (error !== null) return { data: null, error: toMeshError(error) };
  const parsed = parse(data);
  return parsed === null ? { data: null, error: malformed(what) } : { data: parsed, error: null };
}

const authArgs = (auth: DeviceAuth) => ({
  workspaceId: auth.workspaceId,
  tokenHash: auth.tokenHash,
});

/** `IInboxPort` over a Convex client. Translates arguments and envelopes; no business rules. */
export function createConvexInboxPort(convex: ConvexLike): IInboxPort {
  return {
    send: (auth, input: SendInboxItemInput) =>
      call<SentInboxItem>(
        () => convex.mutation(api.send, defined({ ...authArgs(auth), ...input })),
        (data) => {
          const parsed = SentSchema.safeParse(data);
          return parsed.success
            ? {
                id: parsed.data.id,
                ...(parsed.data.expiresAt !== undefined
                  ? { expiresAt: parsed.data.expiresAt }
                  : {}),
              }
            : null;
        },
        "send response",
      ),

    list: (auth, input?: ListInboxItemsInput) =>
      call<InboxPage>(
        () => convex.query(api.list, defined({ ...authArgs(auth), ...input })),
        (data) => {
          const parsed = PageSchema.safeParse(data);
          return parsed.success ? parsed.data : null;
        },
        "inbox page",
      ),

    togglePin: (auth, itemId) =>
      call<void>(
        () => convex.mutation(api.togglePin, { ...authArgs(auth), itemId }),
        () => undefined as void,
        "pin response",
      ),

    remove: (auth, itemId) =>
      call<void>(
        () => convex.mutation(api.remove, { ...authArgs(auth), itemId }),
        () => undefined as void,
        "remove response",
      ),
  };
}
