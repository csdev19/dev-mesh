import { buildRecordAad, decryptPayloadText, encryptPayload } from "@dev-mesh/crypto";
import { createMeshError } from "@dev-mesh/domain/errors";
import {
  ACTION_OUTPUT_CIPHERTEXT_MAX_BASE64_CHARS,
  ACTION_OUTPUT_TAIL_MAX_BYTES,
  type ActionRun,
} from "@dev-mesh/domain/schemas";
import { fail, invalid, ok, type AppResult } from "./shared";

/**
 * AAD of a run output ciphertext. It pins workspace, run id and key version, so
 * the control plane cannot attach one run's output to another run.
 */
export function actionRunOutputAad(workspaceId: string, runId: string, keyVersion: number): string {
  return buildRecordAad({
    workspaceId,
    recordType: "actionRunOutput",
    recordId: runId,
    keyVersion,
  });
}

/**
 * The last `maxBytes` UTF-8 bytes of `text`, cut on a character boundary. The
 * runner keeps a rolling buffer and calls this once at the end.
 */
export function tailUtf8(text: string, maxBytes: number = ACTION_OUTPUT_TAIL_MAX_BYTES): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  // Skip UTF-8 continuation bytes (10xxxxxx) so the cut never splits a character.
  while (start < bytes.length && ((bytes[start] as number) & 0xc0) === 0x80) start += 1;
  return new TextDecoder().decode(bytes.subarray(start));
}

export interface SealActionRunOutputInput {
  readonly workspaceKey: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly keyVersion: number;
  /** Combined stdout/stderr; only its last 16 KB is kept. */
  readonly text: string;
}

export interface SealedActionRunOutput {
  readonly outputCiphertext: string;
  readonly outputNonce: string;
  readonly outputKeyVersion: number;
}

/** Truncates to the 16 KB tail, then seals it for `IActionPort.completeRun`. */
export async function sealActionRunOutput(
  input: SealActionRunOutputInput,
): Promise<AppResult<SealedActionRunOutput>> {
  const tail = tailUtf8(input.text);
  const blob = await encryptPayload(
    input.workspaceKey,
    tail,
    actionRunOutputAad(input.workspaceId, input.runId, input.keyVersion),
  );
  if (blob.ciphertext.length > ACTION_OUTPUT_CIPHERTEXT_MAX_BASE64_CHARS) {
    return invalid("Sealed output exceeds the control-plane budget.");
  }
  return ok({
    outputCiphertext: blob.ciphertext,
    outputNonce: blob.nonce,
    outputKeyVersion: input.keyVersion,
  });
}

/** Decrypts a finished run's output tail, or `DECRYPT_FAILED`. */
export async function openActionRunOutput(
  workspaceKeys: Readonly<Record<number, string>>,
  run: Pick<
    ActionRun,
    "workspaceId" | "runId" | "outputCiphertext" | "outputNonce" | "outputKeyVersion"
  >,
): Promise<AppResult<string | null>> {
  if (run.outputCiphertext === undefined) return ok(null);
  const key = run.outputKeyVersion === undefined ? undefined : workspaceKeys[run.outputKeyVersion];
  if (run.outputNonce === undefined || run.outputKeyVersion === undefined || key === undefined) {
    return fail(createMeshError("DECRYPT_FAILED"));
  }
  const opened = await decryptPayloadText(
    key,
    run.outputCiphertext,
    run.outputNonce,
    actionRunOutputAad(run.workspaceId, run.runId, run.outputKeyVersion),
  );
  return opened.error ? fail(createMeshError("DECRYPT_FAILED")) : ok(opened.data);
}
