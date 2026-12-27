/**
 * row-list.test.ts — the Problems list as plain values (lib/fst/row-list.ts): which rows, filed under
 * what, counted how, and the batch on offer.
 */
import { describe, it, expect } from "vitest";
import { batchOffer, chipLabel, chipModel, panelRows, poolOf, probKey, typeKey, typeLabel, type ListFilter } from "../lib/fst/row-list.js";
import { HESITATIONS, inPool, type FillerPool } from "../lib/remove-fillers-edits.js";
import type { FillerHit } from "../lib/filler-detect.js";
import type { LintRow } from "../lib/fst/routes.js";

let n = 0;
const row = (rule: string, more: object = {}): LintRow => {
  const at = ++n;
  return { rule, message: `${rule} ${at}`, speaker: "adam", tier: "check", srcStart: at, srcEnd: at + 0.5, compTime: at, ...more } as unknown as LintRow;
};
const F: ListFilter = { view: "todo", tier: "all", typeSel: "", qOnly: false, qSet: "", qOpen: false, sort: { key: "time", dir: 1 } };
const NONE = new Set<string>();
const list = (rows: LintRow[], f: Partial<ListFilter> = {}, hidden: ReadonlySet<string> = NONE) => panelRows(rows, { ...F, ...f }, hidden, HESITATIONS);
const batch = (rows: LintRow[], f: Partial<ListFilter> = {}, hidden: ReadonlySet<string> = NONE) =>
  batchOffer(list(rows, f, hidden), rows, { ...F, ...f }, hidden, HESITATIONS);
const um = (more: object = {}) => row("tau-filler", { category: "free", text: "um", ...more });

describe("poolOf against the server's inPool", () => {
  const TEXTS = ["um", "Um,", "um uh", "like", "um like", "right.", "um—uh", "uh 2", "…", "", "mm-hmm"];
  const POOLS: Exclude<FillerPool, "default">[] = ["auto", "seam-safe", "word-safe", "near-word"];
  it("files every filler in the pool the server cuts it with, and no other", () => {
    for (const category of ["free", "near", "embedded"] as const)
      for (const text of TEXTS) {
        const hit = { text, category } as FillerHit;
        const mine = poolOf(um({ text, category }), HESITATIONS);
        expect(POOLS.filter((p) => inPool(hit, p)), `${category} “${text}”`).toEqual(mine ? [mine] : []);
      }
  });
  it("one someone is talking over is in none (the server leaves it out too)", () => {
    expect(poolOf(um({ otherTalking: true }), HESITATIONS)).toBeNull();
  });
});

describe("the kind a row is filed under", () => {
  it.each<[LintRow, string, string]>([
    [um(), "auto-filler", "auto-filler"],
    [um({ text: "like" }), "seam-safe", "seam-safe"],
    [um({ category: "near" }), "word-safe", "word-safe"],
    [um({ category: "near", text: "like" }), "tau-filler", "filler"],
    [um({ otherTalking: true }), "tau-filler", "filler"],
    [um({ category: "embedded", quiet: { t0: 1, t1: 2 } }), "mute-only", "filler"],
    [row("tau-cut-sound", { redact: true, mutes: [{}] }), "redact", "redact"],
    [row("tau-cut-sound", { seamGap: 0.2 }), "closable", "cut-sound"],
    [row("tau-cut-sound"), "seam", "cut-sound"],
    [row("tau-crosstalk", { category: "continuer" }), "continuer", "◗ continuer"],
    [row("tau-crosstalk", { category: "crosstalk" }), "tau-crosstalk", "⇄ crosstalk"],
    [row("tau-suspect-sliver", { sliverAction: "absorb" }), "sliver", "⊂ absorb"],
    [row("tau-suspect-sliver"), "sliver", "sliver"],
    [row("tau-suspect-seam"), "seam", "no-breath"],
    [row("tau-tight-seam"), "seam", "tight-turn"],
    [row("tau-cut-sound", { also: [row("tau-cut-sound", { redact: true, mutes: [{}] })] }), "redact", "cut-sound"],
    [row("mark-cuts"), "mark-cuts", "question"],
  ])("%#", (r, key, label) => expect([typeKey(r, HESITATIONS), typeLabel(r, HESITATIONS)]).toEqual([key, label]));
  it("a chip has a name of its own where one kind is several", () => {
    expect(["auto-filler", "closable", "tau-suspect-gap"].map(chipLabel)).toEqual(["filler·auto", "seam·⇥ closable", "gap"]);
  });
});

describe("panelRows", () => {
  const open = row("tau-suspect-seam", { tier: "fix" }), low = um({ tier: "info" }), done = um({ resolved: true, resolvedAt: "2026-02" }), off = um({ ignored: true, ignoredAt: "2026-03" });
  const all = [open, low, done, off];
  it("view, tier and kind", () => {
    expect(list(all)).toEqual([open, low]);
    expect(list(all, { tier: "fix" })).toEqual([open]);
    expect(list(all, { typeSel: "auto-filler" })).toEqual([low]);
    expect(list(all, { view: "done" })).toEqual([done, off]);
  });
  it("a row whose edit is on its way is off the list; the resolved record of it stays", () => {
    const hidden = new Set([probKey(open), probKey(done)]);
    expect(list(all, {}, hidden)).toEqual([low]);
    expect(list(all, { view: "done" }, hidden)).toEqual([done, off]);
  });
  it("sorts by time, by when it was handled (open rows last either way), by kind and by what it says", () => {
    expect(list(all, { sort: { key: "time", dir: -1 } })).toEqual([low, open]);
    expect(list(all, { view: "done", sort: { key: "when", dir: -1 } })).toEqual([off, done]);
    const q = (i: LintRow) => ({ ...i, questions: [{ set: "s", answer: [] }] }) as unknown as LintRow;
    for (const dir of [1, -1] as const) expect(list([q(open), q(done)], { qOnly: true, sort: { key: "when", dir } }).map((i) => !!i.resolved)).toEqual([true, false]);
    expect(list(all, { sort: { key: "type", dir: 1 } })).toEqual([low, open]);
  });
  it("the question view shows asked rows whatever their view or tier, one set or the unanswered", () => {
    const ask = (i: LintRow, set: string, answer: string[]) => ({ ...i, questions: [{ set, answer }] }) as unknown as LintRow;
    const a = ask(done, "cuts", ["yes"]), b = ask(low, "seams", []);
    expect(list([open, a, b], { qOnly: true, tier: "fix" })).toEqual([b, a]);
    expect(list([open, a, b], { qOnly: true, qSet: "cuts" })).toEqual([a]);
    expect(list([open, a, b], { qOnly: true, qOpen: true })).toEqual([b]);
  });
});

describe("chipModel", () => {
  it("counts what each view, tier and kind holds, most first; a kind with no rows left is not selected", () => {
    const rows = [um(), um(), row("tau-suspect-seam", { tier: "fix" }), um({ ignored: true })];
    const m = chipModel(rows, { ...F, typeSel: "auto-filler" }, HESITATIONS);
    expect(m).toEqual({ open: 3, done: 1, tiers: { fix: 1, check: 2, info: 0 }, typeSel: "auto-filler",
      types: [{ key: "auto-filler", label: "filler·auto", count: 2 }, { key: "seam", label: "seam", count: 1 }] });
    expect(chipModel(rows, { ...F, tier: "fix", typeSel: "auto-filler" }, HESITATIONS).typeSel).toBe("");
  });
});

it("sound with no words is filed with the silences, under its own tag", () => {
  const rows = [row("tau-silence"), row("tau-suspect-gap")];
  expect(chipModel(rows, F, HESITATIONS).types).toEqual([{ key: "tau-silence", label: "silence", count: 2 }]);
  expect(rows.map((r) => typeLabel(r, HESITATIONS))).toEqual(["silence", "gap"]);
});

describe("batchOffer", () => {
  const silence = (more: object = {}) => row("tau-silence", { savedS: 0.5, ...more });
  const sliver = (sliverAction: string, more: object = {}) => row("tau-suspect-sliver", { sliverAction, tauId: `t${n}`, durationS: 0.05, ...more });

  it("a pool chip offers its pool: how many, how long, what stays", () => {
    const rows = [um(), um(), um({ conf: "low" }), row("tau-suspect-seam")];
    expect(batch(rows, { typeSel: "auto-filler" })).toMatchObject({ label: "Remove all 2 (1.0s) · 1 low-conf stay", confirm: "really remove 2?", write: { kind: "remove-pool", pool: "auto", n: 2, conf: "pool" } });
    expect(batch(rows), "no kind chosen").toBeNull();
    expect(batch(rows, { typeSel: "seam" }), "a kind with no batch").toBeNull();
  });
  it("a gap among the silences is not trimmed, and does not take the batch away", () => {
    expect(batch([silence(), silence(), row("tau-suspect-gap")], { typeSel: "tau-silence" })).toMatchObject({ key: "trim-silence:2", write: { kind: "trim-silence" } });
    expect(batch([row("tau-suspect-gap")], { typeSel: "tau-silence" })).toBeNull();
  });
  it("a list of low-confidence rows alone is the low batch", () => {
    const rows = [um(), um({ conf: "low", tier: "info" })];
    expect(batch(rows, { typeSel: "auto-filler", tier: "info" })?.write).toEqual({ kind: "remove-pool", pool: "auto", n: 1, conf: "low" });
  });
  it("fillers under the other speaker stay, and a pool of nothing else is clear", () => {
    const near = um({ category: "near", text: "like" }), under = um({ otherTalking: true });
    expect(batch([near, under], { typeSel: "tau-filler" })).toMatchObject({ label: "Remove all 1 (0.5s) · 1 under the other speaker stay", write: { pool: "near-word", n: 1 } });
    expect(batch([under], { typeSel: "tau-filler" })).toMatchObject({ label: "pool clear", write: null });
  });
  it("nothing in Done or the question view: the server would act on the open rows those don't show", () => {
    const rows = [um(), um({ resolved: true }), { ...um(), questions: [{ set: "s", answer: [] }] } as unknown as LintRow];
    expect(list(rows, { view: "done", typeSel: "auto-filler" })).toHaveLength(1);
    expect(batch(rows, { view: "done", typeSel: "auto-filler" })).toBeNull();
    expect(batch(rows, { qOnly: true, typeSel: "auto-filler" })).toBeNull();
    const slivers = [sliver("absorb", { questions: [{ set: "s", answer: [] }] })];
    expect(batch(slivers, { qOnly: true })).toBeNull();
  });
  it("Resolve slivers counts every sliver it will act on, and says how many the list leaves out", () => {
    const rows = [sliver("absorb", { tier: "info" }), sliver("keep", { tier: "info" }), sliver("delete"), sliver("listen"), sliver("absorb", { ignored: true })];
    expect(batch(rows, { tier: "check" })).toMatchObject({ label: "Resolve slivers: 1 absorb · 1 delete · 1 keep · 1 to listen · 2 not shown", confirm: "really resolve 3?", write: { kind: "resolve-slivers" } });
    expect(batch(rows)?.label).toBe("Resolve slivers: 1 absorb · 1 delete · 1 keep · 1 to listen");
    expect(batch([...rows, um()]), "another kind on the list").toBeNull();
  });
  it("slivers that only need an ear are removed by id: exactly the ones listed", () => {
    const rows = [sliver("listen", { tauId: "x" }), sliver("listen", { tauId: undefined })];
    expect(batch(rows)).toMatchObject({ label: "Remove all 1 (0.1s) · 1 kept", write: { kind: "remove-slivers", tauIds: ["x"] } });
  });
  it("Trim silences counts every open silence", () => {
    const rows = [silence(), silence({ tier: "fix" }), silence({ ignored: true })];
    expect(batch(rows, { tier: "check" })).toMatchObject({ label: "Trim silences: 2 · −1.0s · 1 not shown", write: { kind: "trim-silence" } });
  });
  it("a row whose edit is on its way is not counted again, and the armed press is for that many", () => {
    const rows = [um(), um()], hidden = new Set([probKey(rows[0])]);
    const [before, after] = [batch(rows, { typeSel: "auto-filler" }), batch(rows, { typeSel: "auto-filler" }, hidden)];
    expect(after?.write).toMatchObject({ n: 1 });
    expect(after?.key).not.toBe(before?.key);
  });
});
