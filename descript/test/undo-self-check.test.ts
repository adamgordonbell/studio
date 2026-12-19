/**
 * undo-self-check.test.ts — the check that undoing a whole run gave the text back
 * (lib/fst/run-check.ts), on the fixture project in memory:
 *
 *   - it passes when a whole run is undone and nothing else happened, and waits for half a run;
 *   - it trips when the text is changed between a run and its undo by something the log does
 *     not hold, and says which text;
 *   - a full rebuild after a run is seen in the commit log (`rewritesSince`), and past it the
 *     undo is not exact (why `revert` refuses past one without --past-rebuild).
 */
import { describe, it, expect } from "vitest";
import { clips, seqText, silence, specs, start, tick } from "./fix-run-helpers.js";
import { scenario, fullRebuild } from "./stored-breaks-fixture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { rewritesSince, selfCheckRun, stampRun } from "../lib/fst/run-check.js";
import type { Edit } from "../lib/store/types.js";
import { liveActions, type ActionEntry } from "../lib/fst/resolved.js";

describe("the undo self-check", () => {
  it("passes when a whole run is undone and nothing else happened", async () => {
    const p0 = start();
    const r = silence(p0, "redact-bleeds", specs(p0, 0, 3, 500));
    const rows = stampRun(r.rows, p0);
    await tick();
    const u = undoRows(r.project, rows, { live: new Set(rows.map((x) => x.id)), log: rows });
    const log = [...rows, ...u.done.map((d) => d.entry)];
    expect(selfCheckRun(u.project, log, rows[0].runStamp!.id)).toEqual({ status: "ok", checked: expect.any(Array) });
    // half a run undone: no verdict yet
    const half = undoRows(r.project, rows.slice(0, 1), { live: new Set(rows.map((x) => x.id)), log: rows });
    expect(selfCheckRun(half.project, [...rows, ...half.done.map((d) => d.entry)], rows[0].runStamp!.id)).toEqual({ status: "skipped", why: "the run is not wholly undone" });
  }, 180_000);

  it("trips when the text is changed between the run and its undo by something the log does not hold", async () => {
    const p0 = start();
    const r = silence(p0, "redact-bleeds", specs(p0, 0, 3, 500));
    const rows = stampRun(r.rows, p0);
    await tick();
    // between the run and its undo, the sequence's stored text gets a paragraph break the log
    // knows nothing of (a hand edit of the transcript, a fix that records no row)
    const seqTranscript = (r.project.doc.transcripts ?? []).find((t) => t.id === r.project.sequences[0].transcript?.id)!;
    const tau = (seqTranscript.timeline?.superTau?.taus ?? []).find((t) => (t.text?.string ?? "").includes(" the "))!;
    const tampered = applyEdits(r.project, [{ type: "setTranscriptTauText", tauId: tau.id, text: tau.text.string.replace(" the ", " the\n") } as Edit]);
    expect(seqText(tampered)).not.toBe(seqText(r.project));
    const u = undoRows(tampered, rows, { live: new Set(rows.map((x) => x.id)), log: rows });
    expect(u.refused).toEqual([]);
    // the tracks are back to the bit, so the comparison is made, and it trips on the sequence
    expect(clips(u.project)).toStrictEqual(clips(p0));
    const check = selfCheckRun(u.project, [...rows, ...u.done.map((d) => d.entry)], rows[0].runStamp!.id);
    expect(check.status).toBe("mismatch");
    if (check.status !== "mismatch") return;
    expect(check.differs[0]).toMatch(/^sequence ".*" text: differs from before the run/);
    expect(check.differs[0]).toContain("same count, different words, breaks or punctuation");
  }, 180_000);
});

describe("a full rebuild after a run", () => {
  it("is seen in the commit log, and past it the undo does not give the stored text back", async () => {
    // the project whose stored sequence text is not what a full rebuild writes
    const { p0, spec } = scenario();
    const r = silence(p0, "redact-bleeds", [spec]);
    const rows = stampRun(r.rows, p0);
    await tick();
    const rebuilt = fullRebuild(r.project);
    const u = undoRows(rebuilt, rows, { live: new Set(rows.map((x) => x.id)), log: rows });
    expect(u.refused).toEqual([]);
    const log = [...rows, ...u.done.map((d) => d.entry)];
    // the audio is back to the bit; the stored text is the rebuild's, not what it was
    expect(clips(u.project)).toStrictEqual(clips(p0));
    expect(seqText(u.project)).not.toBe(seqText(p0));
    const check = selfCheckRun(u.project, log, rows[0].runStamp!.id);
    expect(check.status).toBe("mismatch");
    if (check.status === "mismatch") expect(check.differs.some((d) => d.startsWith("sequence"))).toBe(true);

    // what cli/revert.ts reads to refuse it: a sequence-rewriting commit after the run
    const at = rows[0].at;
    const later = new Date(Date.parse(at) + 60_000).toISOString();
    const commits = [
      { edit: { message: "studio: redact-bleeds" }, server: { timestamp: at } },
      { edit: { message: "studio: restore-alignment" }, server: { timestamp: later } },
      { edit: { message: "studio: lint-fix,seq-rewrite" }, server: { timestamp: later } },
      { edit: { message: "studio: lint-fix" }, server: { timestamp: later } },
      { edit: { message: "Autosave" }, server: { timestamp: later } },
    ];
    expect(rewritesSince(commits, at)).toEqual([expect.stringContaining("`restore-alignment`"), expect.stringContaining("`seq-rewrite`")]);
    expect(rewritesSince(commits.slice(0, 1), at)).toEqual([]);
    // with the barrier named, the check stands aside instead of failing
    expect(selfCheckRun(u.project, log, rows[0].runStamp!.id, { barrier: "`restore-alignment`" })).toEqual({ status: "skipped", why: "not exact past `restore-alignment`" });
  }, 180_000);
});


describe("later runs, and when they count against the check", () => {
  it("a later run wholly undone does not count; one still applied (or redone) does, and is named as a run", async () => {
    const p0 = start();
    const log: ActionEntry[] = [];
    const live = () => new Set(liveActions(log).map((e) => e.id));
    const a = silence(p0, "redact-bleeds", specs(p0, 0, 5, 600));
    log.push(...stampRun(a.rows, p0));
    await tick();
    const b = silence(a.project, "remove-continuers", specs(a.project, 1, 9, 600));
    log.push(...stampRun(b.rows, a.project));
    await tick();

    // undo A with B still applied: skipped, and the reason names the later run
    const early = undoRows(b.project, a.rows, { live: live(), log });
    const check = selfCheckRun(early.project, [...log, ...early.done.map((d) => d.entry)], a.rows[0].runStamp!.id);
    expect(check).toEqual({ status: "skipped", why: `a later run (remove-continuers, ${b.rows.length} row${b.rows.length === 1 ? "" : "s"}) is still applied, on the tracks or the sequence` });

    // undo B (as `revert --op remove-continuers` would), then A: B and its undo cancel, the check is fair
    const ub = undoRows(b.project, b.rows, { live: live(), log });
    log.push(...ub.done.map((d) => d.entry));
    await tick();
    const ua = undoRows(ub.project, a.rows, { live: live(), log });
    log.push(...ua.done.map((d) => d.entry));
    expect(selfCheckRun(ua.project, log, a.rows[0].runStamp!.id)).toEqual(expect.objectContaining({ status: "ok" }));

    // redo B (undo its undo): B is in effect again, and counts
    await tick();
    const redo = undoRows(ua.project, ub.done.map((d) => d.entry), { live: live(), log });
    expect(redo.refused).toEqual([]);
    const logRedo = [...log, ...redo.done.map((d) => d.entry)];
    const again = selfCheckRun(redo.project, logRedo, a.rows[0].runStamp!.id);
    expect(again.status).toBe("skipped");
    if (again.status === "skipped") expect(again.why).toBe(`a later run (remove-continuers, ${b.rows.length} rows) is still applied, on the tracks or the sequence`);
  }, 180_000);
});
