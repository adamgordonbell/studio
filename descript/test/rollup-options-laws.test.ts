/**
 * What a sequence's text written under each option of the merge (lib/text/app-rollup.ts) has to hold:
 * written, stored and read back, it is still that merge, to the return gate's own comparison; no word in
 * it ends after the next one starts; and no recording's word list is another than it was.
 *
 * No roll-up we write takes an option, and there is no switch for one: they are put in here.
 */
import { describe, expect, it, vi } from "vitest";
import { compareWithRollup } from "../lib/episode/return-gate.js";
import { lateEnds } from "../lib/load-heals.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { pickedWords } from "../lib/resolve-formatted-words.js";
import type { LateAfter } from "../lib/text/app-rollup.js";
import type { ResolvedProject } from "../lib/types.js";
import { backup, sharedAsync } from "./exact-fixtures.js";
import { sliceEdit, WHOLE } from "./ui-edit-slice.js";

const asked = vi.hoisted((): { yeahsGiveWay?: boolean; lateWords?: LateAfter } => ({}));
vi.mock("../lib/text/app-rollup.js", async (real) => {
  const merge = await real<typeof import("../lib/text/app-rollup.js")>();
  return { ...merge, appRollup: (tracks: Parameters<typeof merge.appRollup>[0], opts: Parameters<typeof merge.appRollup>[1]) => merge.appRollup(tracks, { ...opts, ...asked }) };
});

// The slice has no stored levels, so there only the third fires; on 116 each option does.
const CASES: [string, string, typeof asked][] = [
  ["both, after a third", "slice", { yeahsGiveWay: true, lateWords: "third" }],
  ...(WHOLE
    ? ([
        ["yeahs give way", "116/116.debackup", { yeahsGiveWay: true }],
        ["late words, after the peak", "116/116.debackup", { lateWords: "peak" }],
        ["both, after the peak", "116/116.debackup", { yeahsGiveWay: true, lateWords: "peak" }],
      ] satisfies [string, string, typeof asked][])
    : []),
];
const open = (name: string): Promise<ResolvedProject> => sharedAsync(`options:${name}`, async () => (name === "slice" ? sliceEdit() : backup(name)), (p) => [p.doc]);

/** What reading a saved document makes of it. */
const readBack = (p: ResolvedProject) => resolveProject(JSON.parse(JSON.stringify({ ...p.doc, validity: undefined })) as typeof p.doc);
const recordings = (p: ResolvedProject) => JSON.stringify(p.tracks.map((t) => t.alignment));

describe("a text written with an option of the merge", { timeout: 90_000 }, () => {
  it.each(CASES)("reads back as the same merge: %s (%s)", async (_, name, options) => {
    const before = await open(name);
    Object.assign(asked, { yeahsGiveWay: undefined, lateWords: undefined }, options);
    const rebuilt = applyEdits(before, before.sequences.filter((s) => s.tracks.length > 0).map((s) => ({ type: "rebuildSequenceAlignment" as const, sequenceMediaRefId: s.mediaRef.id, full: true })));
    const read = readBack(rebuilt);
    expect(compareWithRollup(read).filter((c) => !c.equal && !c.error)).toEqual([]);
    expect(recordings(read)).toBe(recordings(before));
    for (const seq of read.sequences.filter((s) => s.tracks.length > 0)) {
      expect([...lateEnds(seq.formattedWords)].filter(([i]) => seq.formattedWords[i].endTime > (seq.formattedWords[i + 1]?.startTime ?? Infinity))).toEqual([]);
      expect(pickedWords(seq).strays).toEqual([]);
    }
  });
});
