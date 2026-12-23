/** What a run says it did not prove (scripts/test-skipped.ts). */
import { expect, it } from "vitest";
import { needs, notRunLine } from "../scripts/test-skipped.js";

it("names what each skipped group needs and where, then the tiers not asked for; nothing when nothing was left out", () => {
  expect(needs("ID3 chapters in an MP3 [needs ffmpeg with libmp3lame] > writes them")).toEqual(["ffmpeg with libmp3lame"]);
  const skipped = new Map([["test/b.test.ts", new Set(["ffmpeg"])], ["test/x/a.test.ts", new Set(["ffmpeg", "uv"])]]);
  expect(notRunLine(skipped, ["heavy tier (4)"])).toBe("Not run: needs ffmpeg (a, b) · needs uv (a) · heavy tier (4)");
  expect(notRunLine(new Map(), [])).toBeNull();
});
