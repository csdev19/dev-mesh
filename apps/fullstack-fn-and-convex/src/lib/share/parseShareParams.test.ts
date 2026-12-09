import { describe, expect, it } from "vitest";
import { parseShareParams, readShareParams } from "./parseShareParams";

describe("readShareParams", () => {
  it("reads title, text and url from a query string", () => {
    const params = readShareParams("?title=Hello&text=World&url=https%3A%2F%2Fexample.com");
    expect(params).toEqual({ title: "Hello", text: "World", url: "https://example.com" });
  });

  it("leaves JSON-looking and numeric text untouched", () => {
    const json = '{"a":1,"b":[true]}';
    expect(readShareParams(`text=${encodeURIComponent(json)}`).text).toBe(json);
    expect(readShareParams("text=42").text).toBe("42");
    expect(readShareParams("text=007").text).toBe("007");
  });

  it("returns undefined for absent params", () => {
    expect(readShareParams("")).toEqual({ title: undefined, text: undefined, url: undefined });
  });
});

describe("parseShareParams", () => {
  it("returns null when nothing usable was shared", () => {
    expect(parseShareParams({})).toBeNull();
    expect(parseShareParams({ title: "  ", text: "", url: " \n" })).toBeNull();
  });

  it("uses a lone url as the text", () => {
    expect(parseShareParams({ url: "https://example.com/a" })).toEqual({
      text: "https://example.com/a",
    });
  });

  it("uses a lone text, and keeps a distinct title", () => {
    expect(parseShareParams({ text: "git status" })).toEqual({ text: "git status" });
    expect(parseShareParams({ title: "Note", text: "git status" })).toEqual({
      text: "git status",
      title: "Note",
    });
  });

  it("falls back to the title when only a title was shared", () => {
    expect(parseShareParams({ title: "Just a title" })).toEqual({ text: "Just a title" });
  });

  it("appends the url to the text when the text does not contain it", () => {
    expect(
      parseShareParams({ text: "Read this", url: "https://example.com/post", title: "Post" }),
    ).toEqual({ text: "Read this\nhttps://example.com/post", title: "Post" });
  });

  it("does not duplicate a url that the text already contains (Android Chrome)", () => {
    const url = "https://example.com/post";
    expect(parseShareParams({ text: `Post title ${url}`, url })).toEqual({
      text: `Post title ${url}`,
    });
  });

  it("treats text that is itself the url as one url", () => {
    const url = "http://localhost:5173/checkout";
    expect(parseShareParams({ text: url, url })).toEqual({ text: url });
    expect(parseShareParams({ text: url })).toEqual({ text: url });
  });

  it("drops a title that only repeats the body", () => {
    expect(parseShareParams({ title: "https://a.dev", url: "https://a.dev" })).toEqual({
      text: "https://a.dev",
    });
  });

  it("trims surrounding whitespace", () => {
    expect(parseShareParams({ text: "  hi \n", title: " T " })).toEqual({ text: "hi", title: "T" });
  });
});
