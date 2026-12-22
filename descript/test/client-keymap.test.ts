/** client-keymap.test.ts — which shortcut a key press fires, and what focus does to it. */
import { describe, expect, it, vi } from "vitest";
import { dispatchKey, takesLetters, typesText, type FocusTarget, type KeyBinding } from "../client/keymap.js";

const checkbox = { tagName: "INPUT", type: "checkbox" }, text = { tagName: "INPUT", type: "text" };
const select = { tagName: "SELECT" }, body = { tagName: "BODY" };
const press = (key: string, target: FocusTarget | null): KeyboardEvent => ({ key, target, preventDefault: vi.fn() }) as unknown as KeyboardEvent;
const row = (o: Partial<KeyBinding> = {}): KeyBinding => ({ key: "n", match: (e) => e.key === "n", run: vi.fn(), ...o });

describe("focus", () => {
  it("text fields type; a checkbox, a picker, a button and the page do not", () => {
    expect([text, { tagName: "INPUT" }, { tagName: "TEXTAREA" }, { tagName: "DIV", isContentEditable: true }].map(typesText)).toEqual([true, true, true, true]);
    expect([checkbox, select, { tagName: "BUTTON" }, body, null].map(typesText)).toEqual([false, false, false, false, false]);
  });
  it("a picker keeps letters", () => {
    expect([select, text, checkbox, null].map(takesLetters)).toEqual([true, true, false, false]);
  });
});

describe("a key press", () => {
  it("works while a layer checkbox has focus, and not in a text field", () => {
    const n = row({ not: takesLetters });
    expect(dispatchKey([n], press("n", checkbox))).toBe(n);
    expect(dispatchKey([n], press("n", text))).toBeNull();
    expect(n.run).toHaveBeenCalledTimes(1);
  });
  it("runs the first row that takes it, and only that one", () => {
    const held = row({ not: () => true }), first = row(), second = row();
    expect(dispatchKey([held, first, second], press("n", body))).toBe(first);
    expect([held.run, second.run].map((f) => vi.mocked(f).mock.calls.length)).toEqual([0, 0]);
  });
  it("stops the browser's own action only where the row says so", () => {
    const kept = press("n", body), stopped = press("n", body);
    dispatchKey([row()], kept); dispatchKey([row({ prevent: true })], stopped);
    expect(kept.preventDefault).not.toHaveBeenCalled();
    expect(stopped.preventDefault).toHaveBeenCalled();
  });
});
