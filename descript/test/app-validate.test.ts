/**
 * lib/app-validate.ts, our port of the Descript app's document validator: what it says of every
 * fixture and of each kind of break. The expected verdicts are the app's own, taken from its code
 * by test/app-validate-oracle.test.ts.
 */
import { describe, it, expect } from "vitest";
import { CASES, FIXTURE_VERDICTS, caseDoc, copyDoc } from "./app-validate-cases.js";
import { backupDoc } from "./fixture-docs.js";
import { loadDoc } from "./fst-commit-fuzz-util.js";
import { appProblems, appWouldReject } from "../lib/app-validate.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { DescriptDocument } from "../lib/types.js";
import { trackById } from "../lib/id-types.js";

const bare = (s: string) => s.replace(/\.$/, "");

describe("appWouldReject", () => {
  it.each(Object.entries(FIXTURE_VERDICTS))("%s: %s", async (name, app) => {
    const found = appWouldReject(name === "ui-edit" ? loadDoc() : await backupDoc(name));
    if (app) expect(found[0]).toContain(bare(app));
    else expect(found).toEqual([]);
  });

  const base = caseDoc();
  it.each(CASES)("$name", async ({ change, app }) => {
    const doc = copyDoc(await base);
    change(doc);
    const found = appWouldReject(doc);
    if (app) expect(found[0]?.startsWith(bare(app)), found[0] ?? "accepted").toBe(true);
    else expect(found).toEqual([]);
  });

  it("names the clip, by a key that outlives an edit elsewhere", async () => {
    const doc = copyDoc(await base);
    CASES.find((c) => c.name === "an extra word in a struck clip")!.change(doc);
    const [p, ...rest] = appProblems(doc);
    expect(rest).toEqual([]);
    const tau = doc.compositions.flatMap((c) => c.timeline.superTau.taus).find((t) => t.id === p.id)!;
    expect(tau.isBlocked).toBe(true);
    tau.audioSegment!.gain = 0.5;
    expect(appProblems(doc)).toEqual([p]);
  });

  // A composition can play a track's own recording directly, not through the sequence. A silence on
  // the track does not change that clip's sound or its alignment, so its text keeps the word.
  it("accepts a silence on a track whose recording a composition also plays directly", async () => {
    const p = resolveProject(await backupDoc("116/116.debackup")); // its microphone sequence, which the cases leave out
    const played = new Set(p.compositions.flatMap((c) => c.taus.map((t) => t.audioSegment?.mediaRefId)));
    const track = p.tracks.find((t) => played.has(t.mediaRef.id))!;
    const { startTime: s0, endTime: s1 } = track.formattedWords[9];
    const { edits } = buildTrackRedactBatchEdits(p, [{ track: trackById(track.mediaRef.id), s0, s1 }]);
    expect(appWouldReject(applyEdits(p, edits).doc)).toEqual([]);
  });

  it("calls a document it cannot read invalid, and does not throw", () => {
    expect(appWouldReject({ compositions: [{ id: "c" }] } as unknown as DescriptDocument)).toHaveLength(1);
  });
});
