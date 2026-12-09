import { describe, expect, it } from "vitest";
import { MAX_DISPLAY_CHARS, sanitizeInline, sanitizeRunOutput } from "./runOutput";

const ESC = "\u001b";

describe("sanitizeRunOutput", () => {
  it("keeps ordinary text, tabs and line breaks", () => {
    expect(sanitizeRunOutput("a\tb\nc")).toBe("a\tb\nc");
  });

  it("strips colour and cursor sequences", () => {
    expect(sanitizeRunOutput(`${ESC}[31mred${ESC}[0m ok`)).toBe("red ok");
    expect(sanitizeRunOutput(`${ESC}[2J${ESC}[Hclean`)).toBe("clean");
    expect(sanitizeRunOutput(`x${ESC}[1;32;40m!${ESC}[K`)).toBe("x!");
  });

  it("strips OSC sequences such as a window-title change or a hyperlink", () => {
    expect(sanitizeRunOutput(`${ESC}]0;evil title\u0007done`)).toBe("done");
    expect(sanitizeRunOutput(`${ESC}]8;;https://evil.example${ESC}\\link${ESC}]8;;${ESC}\\`)).toBe(
      "link",
    );
  });

  it("does not let an unterminated string sequence swallow later lines", () => {
    expect(sanitizeRunOutput(`${ESC}]0;never closed\nsecond line`)).toBe("\nsecond line");
    expect(sanitizeRunOutput(`${ESC}Pdata\nnext`)).toBe("\nnext");
  });

  it("removes C0, C1 and DEL controls, including backspace and bell", () => {
    expect(sanitizeRunOutput("a\u0008b\u0007c\u0000d\u007fe\u0085f\u009cg")).toBe("abcdefg");
  });

  it("normalises line breaks", () => {
    expect(sanitizeRunOutput("a\r\nb\rc d e")).toBe("a\nb\nc\nd\ne");
  });

  it("removes bidirectional overrides and zero-width characters", () => {
    expect(sanitizeRunOutput("a‮b⁦c​d﻿e")).toBe("abcde");
  });

  it("leaves markup as text: it is the renderer's job to escape it", () => {
    expect(sanitizeRunOutput("<script>alert(1)</script>")).toBe("<script>alert(1)</script>");
  });

  it("keeps only the end of an oversized output", () => {
    const out = sanitizeRunOutput(`${"a".repeat(MAX_DISPLAY_CHARS)}END`);
    expect(out.length).toBe(MAX_DISPLAY_CHARS);
    expect(out.endsWith("END")).toBe(true);
  });
});

describe("sanitizeInline", () => {
  it("collapses to one clean line and cuts at the limit", () => {
    expect(sanitizeInline(`a\n${ESC}[31mb${ESC}[0m   c`)).toBe("a b c");
    expect(sanitizeInline("x".repeat(50), 10)).toBe(`${"x".repeat(9)}…`);
  });
});
