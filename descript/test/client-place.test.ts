import { expect, it } from "vitest";
import { keepPlace, lastPlace } from "../client/place.js";

const box = (): Pick<Storage, "getItem" | "setItem"> => { const m = new Map<string, string>(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); } }; };

it("each composition of each project has its own place", () => {
  const s = box();
  keepPlace(s, "p", "a", 12.345, 1); keepPlace(s, "p", "b", 60, 2); keepPlace(s, "q", "a", 7, 3); keepPlace(s, "p", "a", 13, 4);
  expect([lastPlace(s, "p", "a", 100), lastPlace(s, "p", "b", 100), lastPlace(s, "q", "a", 100), lastPlace(s, "q", "b", 100)]).toEqual([13, 60, 7, null]);
});
it("a time past the end, and the very start, are no place to go to", () => {
  const s = box();
  keepPlace(s, "p", "a", 90, 1); expect(lastPlace(s, "p", "a", 80)).toBeNull();
  keepPlace(s, "p", "a", 0, 2); expect(lastPlace(s, "p", "a", 80)).toBeNull();
});
it("keeps the fifty seen last, and starts over from what it cannot read", () => {
  const s = box();
  s.setItem("fstPlace", "{broken");
  for (let i = 0; i < 60; i++) keepPlace(s, "p", "c" + i, 5, i);
  expect([lastPlace(s, "p", "c9", 100), lastPlace(s, "p", "c10", 100)]).toEqual([null, 5]);
});
