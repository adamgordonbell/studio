import { expect, it } from "vitest";
import { dropOldest, getOrMake, mustGet, pushTo } from "../lib/maps.js";

it("getOrMake makes a value once, and pushTo adds to the list it makes", () => {
  const lists = new Map<string, number[]>();
  pushTo(lists, "a", 1);
  pushTo(lists, "a", 2, 3);
  expect(getOrMake(lists, "a", () => [9])).toEqual([1, 2, 3]);
  expect(getOrMake(lists, "b", () => [9])).toBe(lists.get("b"));
});

it("mustGet says what is missing", () => {
  expect(mustGet(new Map([["a", 0]]), "a", "clip")).toBe(0);
  expect(() => mustGet(new Map(), "t9", "clip")).toThrow("no clip for t9");
});

it("dropOldest keeps the entries set last", () => {
  const m = new Map([1, 2, 3, 4].map((n) => [n, n]));
  dropOldest(m, 2);
  expect([...m.keys()]).toEqual([3, 4]);
  dropOldest(m, 5);
  expect(m.size).toBe(2);
});
