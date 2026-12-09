import { describe, expect, it } from "vitest";
import {
  ACCESSORY_KEYS,
  applyKeyboardInput,
  arrowSequence,
  controlChar,
  INITIAL_ACCESSORY_STATE,
  pressAccessoryKey,
  type AccessoryKey,
} from "./accessoryKeys";

const key = (id: string): AccessoryKey => ACCESSORY_KEYS.find((k) => k.id === id)!;

describe("accessory keys", () => {
  it("offers Esc, Tab, Ctrl, the four arrows and | / ~ - in order", () => {
    expect(ACCESSORY_KEYS.map((k) => k.label)).toEqual([
      "Esc",
      "Tab",
      "Ctrl",
      "←",
      "↓",
      "↑",
      "→",
      "|",
      "/",
      "~",
      "-",
    ]);
  });

  it("maps Esc and Tab to their bytes", () => {
    expect(pressAccessoryKey(INITIAL_ACCESSORY_STATE, key("esc")).send).toBe("\x1b");
    expect(pressAccessoryKey(INITIAL_ACCESSORY_STATE, key("tab")).send).toBe("\t");
  });

  it("maps arrows to CSI sequences, or SS3 in application cursor mode", () => {
    expect(arrowSequence("up", false)).toBe("\x1b[A");
    expect(arrowSequence("down", false)).toBe("\x1b[B");
    expect(arrowSequence("right", false)).toBe("\x1b[C");
    expect(arrowSequence("left", false)).toBe("\x1b[D");
    expect(arrowSequence("up", true)).toBe("\x1bOA");
    expect(pressAccessoryKey(INITIAL_ACCESSORY_STATE, key("arrow-left"), true).send).toBe("\x1bOD");
  });

  it("sends quick symbols as typed", () => {
    expect(
      ["char-|", "char-/", "char-~", "char--"].map(
        (id) => pressAccessoryKey(INITIAL_ACCESSORY_STATE, key(id)).send,
      ),
    ).toEqual(["|", "/", "~", "-"]);
  });

  it("controlChar builds control bytes", () => {
    expect(controlChar("c")).toBe("\x03");
    expect(controlChar("C")).toBe("\x03");
    expect(controlChar("a")).toBe("\x01");
    expect(controlChar("z")).toBe("\x1a");
    expect(controlChar("[")).toBe("\x1b");
    expect(controlChar("1")).toBeNull();
    expect(controlChar("cc")).toBeNull();
  });

  it("Ctrl is sticky: the tap arms it, the next soft-keyboard character becomes Ctrl+C", () => {
    const armed = pressAccessoryKey(INITIAL_ACCESSORY_STATE, key("ctrl"));
    expect(armed).toEqual({ state: { ctrl: true }, send: null });
    const typed = applyKeyboardInput(armed.state, "c");
    expect(typed.send).toBe("\x03");
    expect(typed.send!.charCodeAt(0)).toBe(0x03);
    expect(typed.state.ctrl).toBe(false);
  });

  it("tapping Ctrl twice disarms it", () => {
    const once = pressAccessoryKey(INITIAL_ACCESSORY_STATE, key("ctrl"));
    expect(pressAccessoryKey(once.state, key("ctrl")).state.ctrl).toBe(false);
  });

  it("an armed Ctrl is consumed by the next accessory key", () => {
    const armed = pressAccessoryKey(INITIAL_ACCESSORY_STATE, key("ctrl")).state;
    const pressed = pressAccessoryKey(armed, key("tab"));
    expect(pressed.send).toBe("\t");
    expect(pressed.state.ctrl).toBe(false);
  });

  it("passes pastes and characters without a control form through, disarming Ctrl", () => {
    const armed = { ctrl: true };
    expect(applyKeyboardInput(armed, "hello")).toEqual({ state: { ctrl: false }, send: "hello" });
    expect(applyKeyboardInput(armed, "7")).toEqual({ state: { ctrl: false }, send: "7" });
    expect(applyKeyboardInput(INITIAL_ACCESSORY_STATE, "c").send).toBe("c");
  });
});
