import {
  classifyArtifact,
  scanSecrets,
  type ArtifactClassification,
  type SecretKind,
} from "@dev-mesh/domain/classifiers";
import { parseShareParams, type ParsedShare, type ShareParams } from "./parseShareParams";

export interface ShareAnalysis extends ParsedShare {
  readonly classification: ArtifactClassification;
  readonly hasSecret: boolean;
  /** Secret kinds found, never the values. */
  readonly secretMatches: readonly SecretKind[];
}

/**
 * Local preview of what `sendInboxItem` will do: the same classifier and
 * secret scanner, so the screen shows the kind and the warning before the tap.
 * The use case runs both again and stays the authority.
 */
export function analyzeShare(params: ShareParams): ShareAnalysis | null {
  const parsed = parseShareParams(params);
  if (parsed === null) return null;
  const scanned = parsed.title ? `${parsed.text}\n${parsed.title}` : parsed.text;
  const secrets = scanSecrets(scanned);
  return {
    ...parsed,
    classification: classifyArtifact(parsed.text),
    hasSecret: secrets.hasSecret,
    secretMatches: secrets.matches,
  };
}

export type SendDecision =
  | { readonly action: "send"; readonly confirmed: boolean }
  | { readonly action: "confirm"; readonly matches: readonly SecretKind[] };

/**
 * The secret guard. Clean content goes straight out; flagged content waits
 * for an explicit confirmation, after which the use case applies the 2-minute TTL.
 */
export function decideSend(analysis: ShareAnalysis, confirmed: boolean): SendDecision {
  if (!analysis.hasSecret) return { action: "send", confirmed: false };
  return confirmed
    ? { action: "send", confirmed: true }
    : { action: "confirm", matches: analysis.secretMatches };
}
