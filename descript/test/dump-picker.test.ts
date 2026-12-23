/** `descript dump <project>` with no --comp: the number typed at the list of compositions. */
import { expect, it } from "vitest";
import { pickedName } from "../cli/dump.js";
import { requireComposition } from "../lib/pick-comp.js";

const listed = [{ id: "a", name: "Cut" }, { id: "b" }];

it.each([["1", "a"], ["2", "b"]])("%s is the composition on that line, named or not", (answer, id) => {
  expect(requireComposition(listed, pickedName(listed, answer) ?? "nothing picked").id).toBe(id);
});

it.each(["0", "3", "-1", "", "x", "1x", "1.5"])('"%s" is no line of the list', (answer) => expect(pickedName(listed, answer)).toBeUndefined());
