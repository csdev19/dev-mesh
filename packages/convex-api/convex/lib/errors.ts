import { createMeshError, type MeshErrorCode } from "@dev-mesh/domain/errors";
import { v, type Validator } from "convex/values";

/**
 * Error contract of every public Dev Mesh function.
 *
 * Domain failures are returned as data (`{ data: null, error }`), never thrown:
 * a Convex mutation that throws rolls back all of its writes, including the
 * failed-attempt counter and the rate-limit consumption that guard pairing.
 * Only malformed arguments (rejected by the Convex validators) throw.
 */
export type ApiErrorCode = MeshErrorCode | "INVALID_ARGUMENT" | "CONFLICT" | "RATE_LIMITED";

export interface ApiError {
  readonly code: ApiErrorCode;
  readonly message: string;
}

export type ApiResult<T> =
  | { readonly data: T; readonly error: null }
  | { readonly data: null; readonly error: ApiError };

const EXTRA_MESSAGES = {
  INVALID_ARGUMENT: "One or more arguments are invalid.",
  CONFLICT: "The request conflicts with the current state.",
  RATE_LIMITED: "Too many requests; slow down and retry.",
} as const;

export function apiError(code: ApiErrorCode, message?: string): ApiError {
  if (code === "INVALID_ARGUMENT" || code === "CONFLICT" || code === "RATE_LIMITED") {
    return { code, message: message ?? EXTRA_MESSAGES[code] };
  }
  return createMeshError(code, message);
}

/**
 * Thrown by helpers (`requireDevice`, validators) and converted into a
 * `{ data: null, error }` result by {@link attempt}. Because the handler then
 * returns normally, any write made before the throw WOULD be committed: every
 * handler must finish all of its checks before its first write.
 */
export class MeshFailure extends Error {
  readonly error: ApiError;

  constructor(code: ApiErrorCode, message?: string) {
    const error = apiError(code, message);
    super(error.message);
    this.name = "MeshFailure";
    this.error = error;
  }
}

export function failure(code: ApiErrorCode, message?: string): ApiResult<never> {
  return { data: null, error: apiError(code, message) };
}

export function success<T>(data: T): ApiResult<T> {
  return { data, error: null };
}

/** Runs a handler body and converts a {@link MeshFailure} into a result. */
export async function attempt<T>(body: () => Promise<T>): Promise<ApiResult<T>> {
  try {
    return success(await body());
  } catch (error) {
    if (error instanceof MeshFailure) return { data: null, error: error.error };
    throw error;
  }
}

export const apiErrorValidator = v.object({ code: v.string(), message: v.string() });

/** `returns:` validator for `ApiResult<T>`. */
export function resultOf<T extends Validator<unknown, "required", string>>(data: T) {
  return v.object({
    data: v.union(data, v.null()),
    error: v.union(apiErrorValidator, v.null()),
  });
}
