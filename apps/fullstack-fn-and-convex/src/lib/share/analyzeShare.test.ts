import { describe, expect, it } from "vitest";
import { analyzeShare, decideSend } from "./analyzeShare";

const OPENAI_KEY = `sk-${"proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD"}`;

describe("analyzeShare", () => {
  it("returns null for an empty share", () => {
    expect(analyzeShare({})).toBeNull();
  });

  it("classifies a localhost url with its port", () => {
    const analysis = analyzeShare({ url: "http://localhost:5173/checkout" });
    expect(analysis?.classification).toEqual({
      kind: "localhost_url",
      port: 5173,
      path: "/checkout",
    });
    expect(analysis?.hasSecret).toBe(false);
  });

  it("classifies a plain url and a note", () => {
    expect(analyzeShare({ text: "https://example.com/x" })?.classification.kind).toBe("url");
    expect(analyzeShare({ text: "remember the milk" })?.classification.kind).toBe("note");
  });

  it("flags a secret by kind and never exposes the value", () => {
    const analysis = analyzeShare({ text: `OPENAI_API_KEY=${OPENAI_KEY}` });
    expect(analysis?.hasSecret).toBe(true);
    expect(analysis?.secretMatches.length).toBeGreaterThan(0);
    expect(JSON.stringify(analysis?.secretMatches)).not.toContain(OPENAI_KEY);
  });

  it("scans the title too", () => {
    const analysis = analyzeShare({ title: OPENAI_KEY, text: "see title" });
    expect(analysis?.hasSecret).toBe(true);
  });
});

describe("decideSend", () => {
  const clean = analyzeShare({ text: "git status" })!;
  const secret = analyzeShare({ text: `token ${OPENAI_KEY}` })!;

  it("sends clean content straight away", () => {
    expect(decideSend(clean, false)).toEqual({ action: "send", confirmed: false });
  });

  it("asks for confirmation before sending a secret", () => {
    const decision = decideSend(secret, false);
    expect(decision.action).toBe("confirm");
    if (decision.action === "confirm") expect(decision.matches).toEqual(secret.secretMatches);
  });

  it("sends a secret only once it is confirmed", () => {
    expect(decideSend(secret, true)).toEqual({ action: "send", confirmed: true });
  });

  it("ignores a stray confirmation on clean content", () => {
    expect(decideSend(clean, true)).toEqual({ action: "send", confirmed: false });
  });
});
