/**
 * String codes shared with `@dev-mesh/domain` error codes. Defined locally so
 * this package stays free of workspace dependencies.
 */
export type CryptoErrorCode = "DECRYPT_FAILED" | "INVALID_SIGNATURE";

export interface CryptoError {
  readonly code: CryptoErrorCode;
  readonly message: string;
}

/**
 * Result shape mirroring the domain `Result<T, E>` (`{ data, error }`).
 */
export type CryptoResult<T> =
  | { readonly data: T; readonly error: null }
  | { readonly data: null; readonly error: CryptoError };

export function ok<T>(data: T): CryptoResult<T> {
  return { data, error: null };
}

export function fail<T = never>(code: CryptoErrorCode, message: string): CryptoResult<T> {
  return { data: null, error: { code, message } };
}
