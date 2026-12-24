/**
 * undo-self-check.test.ts — the check that undoing a whole run gave the text back
 * (lib/fst/run-check.ts), on the fixture project in memory:
 *
 *   - it passes when a whole run is undone and nothing else happened, and waits for half a run;
 *   - it trips when the text is changed between a run and its undo by something the log does
 *     not hold, and says which text;
 *   - a full rebuild after a run is seen in the commit log (`rewritesSince`), and past it the
 *     undo is not exact (why `revert` refuses past one without --past-rebuild);
 *   - a later run counts against the check while it is applied, not once wholly undone.
 *
 * And `descript revert --op <type>` (was undo-by-type.test.ts): every run of that fix type still
 * in effect is taken back, newest first, and nothing of another type; the other type's run stays
 * and still undoes exactly. It builds on the same two runs as the later-runs case.
 *
 * The fixture and the runs several cases share are made once for the file (exact-fixtures.ts);
 * each case stamps its own copy of the rows (`stampRun` writes the stamp into them).
 */
import { describe, it, expect } from "vitest";
import { clips, seqText, silence, specs, tick, type Spec } from "./fix-run-helpers.js";
import { EPISODES } from "./ui-edit-slice.js";
import { fullRebuild } from "./stored-breaks-fixture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { rewritesSince, selfCheckRun, stampRun } from "../lib/fst/run-check.js";
import type { Edit } from "../lib/store/types.js";
import { liveActions, type ActionEntry } from "../lib/fst/resolved.js";
import { runsToUndo } from "../lib/fst/runs.js";
import type { ResolvedProject } from "../lib/types.js";

describe.each(EPISODES)("on %s", (_, on) => {
  const start = on.rolledUp;
  /** So many words between silences that a run on either has a handful. */
  const every = (n: number) => (on.whole ? n : n / 10);
  const memo = new Map<string, ReturnType<typeof silence>>();
  /** `silence(...)`, made once for the file under `key`; the caller stamps a copy of its rows. */
  const once = (key: string, make: () => ReturnType<typeof silence>) => memo.get(key) ?? (memo.set(key, make()), memo.get(key)!);
  const own = (rows: ActionEntry[]) => structuredClone(rows);
  /** A redact-bleeds run on track 0: every 500th word from the 3rd. */
  const bleeds = () => once("bleeds", () => silence(start(), "redact-bleeds", specs(start(), 0, 3, every(500))));
  /** Two runs, one on the other: redact-bleeds on track 0, then remove-continuers on track 1. */
  const runA = () => once("A", () => silence(start(), "redact-bleeds", specs(start(), 0, 5, every(600))));
  const runB = () => once("B", () => silence(runA().project, "remove-continuers", specs(runA().project, 1, 9, every(600))));

  describe("the undo self-check", () => {
    it("passes when a whole run is undone and nothing else happened", async () => {
      const p0 = start();
      const r = bleeds();
      const rows = stampRun(own(r.rows), p0);
      await tick();
      const u = undoRows(r.project, rows, { live: new Set(rows.map((x) => x.id)), log: rows });
      const log = [...rows, ...u.done.map((d) => d.entry)];
      expect(selfCheckRun(u.project, log, rows[0].runStamp!.id)).toEqual({ status: "ok", checked: expect.any(Array) });
      // half a run undone: no verdict yet
      const half = undoRows(r.project, rows.slice(0, 1), { live: new Set(rows.map((x) => x.id)), log: rows });
      expect(selfCheckRun(half.project, [...rows, ...half.done.map((d) => d.entry)], rows[0].runStamp!.id)).toEqual({ status: "skipped", why: "the run is not wholly undone" });
    }, 180_000);

    on.sliceOnly("trips when the text is changed between the run and its undo by something the log does not hold", async () => {
      const p0 = start();
      const r = bleeds();
      const rows = stampRun(own(r.rows), p0);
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
      const { p0, spec } = on.storedBreaks();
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
      expect(rewritesSince({ commits, partial: false }, at)).toEqual({ rewrites: [expect.stringContaining("`restore-alignment`"), expect.stringContaining("`seq-rewrite`")], cannotTell: false });
      expect(rewritesSince({ commits: commits.slice(0, 1), partial: false }, at)).toEqual({ rewrites: [], cannotTell: false });
      // with the barrier named, the check stands aside instead of failing
      expect(selfCheckRun(u.project, log, rows[0].runStamp!.id, { barrier: "`restore-alignment`" })).toEqual({ status: "skipped", why: "not exact past `restore-alignment`" });
    }, 180_000);
  });


  describe("later runs, and when they count against the check", () => {
    on.sliceOnly("a later run wholly undone does not count; one still applied (or redone) does, and is named as a run", async () => {
      const p0 = start();
      const log: ActionEntry[] = [];
      const live = () => new Set(liveActions(log).map((e) => e.id));
      const A = runA(), B = runB();
      const a = { ...A, rows: stampRun(own(A.rows), p0) };
      log.push(...a.rows);
      await tick();
      const b = { ...B, rows: stampRun(own(B.rows), A.project) };
      log.push(...b.rows);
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

  describe("undo by type", () => {
    on.sliceOnly("takes back every run of the type, newest first, and nothing of the other type", async () => {
      const p0 = start();
      const log: ActionEntry[] = [];
      const run = (p: ResolvedProject, op: string, s: Spec[]) => {
        const r = silence(p, op, s);
        log.push(...stampRun(r.rows, p));
        return r.project;
      };
      // the first two runs as the later-runs case makes them
      const A = runA(), B = runB();
      log.push(...stampRun(own(A.rows), p0));
      log.push(...stampRun(own(B.rows), A.project));
      const p2 = B.project;
      await tick();
      const p3 = run(p2, "redact-bleeds", specs(p2, 0, every(300) + 5, every(600)));
      // the reference: the other type alone
      await tick();
      const only = silence(p0, "remove-continuers", specs(p0, 1, 9, every(600))).project;

      const live = () => new Set(liveActions(log).map((e) => e.id));
      const runs = runsToUndo(log, live(), "redact-bleeds");
      expect(runs.map((r) => r.rows[0].runStamp?.id)).toEqual([log.at(-1)!.runStamp?.id, log[0].runStamp?.id]); // newest first
      let p = p3;
      for (const r of runs) {
        await tick();
        const u = undoRows(p, r.rows, { live: live(), log });
        expect(u.refused).toEqual([]);
        p = u.project;
        log.push(...u.done.map((d) => d.entry));
      }
      expect(runsToUndo(log, live(), "redact-bleeds")).toEqual([]);
      expect(runsToUndo(log, live(), "remove-continuers")).toHaveLength(1);
      // what is left is the other type's work (its clips minted new ids, so compared without)
      expect(clips(p, false)).toStrictEqual(clips(only, false));
      expect(seqText(p)).toBe(seqText(only));
      // the newest bleeds run was undone with the older one still applied: track 0 still had it,
      // so that check could not be fair. The older one's undo left the continuers in effect on
      // track 1: skipped too, and saying why.
      const first = log[0].runStamp!.id;
      expect(selfCheckRun(p, log, first)).toEqual(expect.objectContaining({ status: "skipped" }));
      // and the continuers still come out exactly: everything is back as it started
      await tick();
      const rest = runsToUndo(log, live(), "remove-continuers")[0];
      const u = undoRows(p, rest.rows, { live: live(), log });
      log.push(...u.done.map((d) => d.entry));
      expect(clips(u.project)).toStrictEqual(clips(p0));
      expect(seqText(u.project)).toBe(seqText(p0));
      // its fingerprint was taken with the first bleeds run applied, and that run's undo came
      // after it: not comparable, so the check stands aside rather than crying wolf
      expect(selfCheckRun(u.project, log, rest.rows[0].runStamp!.id)).toEqual(expect.objectContaining({ status: "skipped" }));
    }, 180_000);
  });
});
