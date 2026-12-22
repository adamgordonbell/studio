/** row-model.test.ts — what a Problems row, a History row and the greyed row say (lib/fst/row-model.ts). */
import { describe, it, expect } from "vitest";
import { historyRowModel, rowModel, tombstoneModel, type RowPage } from "../lib/fst/row-model.js";
import { rowOffer } from "../lib/fst/row-offer.js";
import { PANEL } from "../lib/fst/row-policy.js";
import type { HistoryRow, LintRow } from "../lib/fst/routes.js";

const words = new Set(["um"]);
const row = (rule: string, more: object = {}): LintRow => ({ rule, message: "said", speaker: "adam", tier: "check", srcStart: 1, srcEnd: 1.5, compTime: 65.4, ...more }) as unknown as LintRow;
const model = (i: LintRow, page: Partial<RowPage> = {}) => {
  const p: RowPage = { edit: true, sped: false, recheck: false, at: 65.4, qSet: "", words, ...page };
  return rowModel(i, rowOffer(i, p.edit && !p.sped, PANEL), p);
};
const um = (more: object = {}) => row("tau-filler", { category: "free", text: "um", spanClock: "track", seqStart: 1, seqEnd: 1.5, ...more });

describe("rowModel", () => {
  it("carries the handles a test finds it by, and the time without its fraction", () => {
    expect(model(um())).toMatchObject({ cls: "jump", data: { rule: "tau-filler", tier: "check", state: "open", t: "65.40", dur: "0.50", cat: "free" }, time: { text: "1:05" } });
    expect(model(um({ compTime: undefined }), { at: null })).toMatchObject({ cls: "", time: { text: "–" } });
  });
  it.each<[object, string]>([[{ tier: "fix" }, "▲"], [{}, "●"], [{ tier: "info" }, "○"], [{ tier: "info", severity: "error" }, "▲"], [{ resolved: true }, "✓"], [{ ignored: true }, "✗"]])(
    "each state has a glyph, not only a colour: %o", (more, glyph) => expect(model(um(more)).sev?.glyph).toBe(glyph));
  it("names the f button in its hover, and only that one", () => {
    const { buttons } = model(um());
    expect(buttons.map((b) => b.title.endsWith(" · key f"))).toEqual([true, false]);
  });
  it("a sped clip has a badge that says why, and no buttons but Ignore", () => {
    expect(model(um(), { sped: true })).toMatchObject({ notes: [{ text: "⏩ sped clip" }], buttons: [], dismiss: { label: "Ignore", on: true } });
  });
  it("an ignored row can come back; a question row is not ignored", () => {
    expect(model(um({ ignored: true })).dismiss).toMatchObject({ label: "Unignore", on: false });
    expect(model(row("mark-cuts", { mark: true })).dismiss).toBeNull();
  });
  it("a resolved row reverts, or says why not, or waits out an undo", () => {
    const done = (revert: object) => um({ resolved: true, resolvedOp: "cut", resolvedAt: "2026-02-03T10:00:00Z", entryId: "e", revert });
    expect(model(done({ ok: true }))).toMatchObject({ cls: "jump resolvedrow", notes: [{ text: "✓ cut · 2026-02-03" }], buttons: [], revert: { title: expect.stringMatching(/^undo just this fix/) as string } });
    expect(model(done({ ok: true })).revert?.why).toBeUndefined();
    expect(model(done({ ok: false, reason: "moved since" })).revert).toEqual({ title: "moved since", why: "moved since" });
    expect(model(done({ ok: true }), { recheck: true })).toMatchObject({ cls: "jump resolvedrow provisional", revert: { why: "re-checking…" } });
    expect(model(done({ ok: true }), { edit: false }).revert).toBeNull();
  });
  it("low confidence and questions are badges, the explanation on hover", () => {
    const m = model(um({ conf: "low", questions: [{ set: "s", id: "a", title: "Cuts", text: "keep?", answer: [] }] }));
    expect(m.tags.map((t) => t.text)).toEqual(["auto-filler", "⚠ low", "?"]);
    expect(m.data.q).toBe("s/a");
  });
});

describe("historyRowModel", () => {
  const entry = (more: object): HistoryRow => ({ at: "2026-02-03T10:00:00Z", op: "cut", kind: "resolve", message: "m", compTime: 65.4, ...more }) as HistoryRow;
  const model = (more: object, edit = true) => historyRowModel(entry(more), { edit, recorded: "10:00" });
  it("the time is where it plays; when it was recorded is on hover", () => {
    expect(model({})).toMatchObject({ cls: "jump", data: { kind: "resolve", t: "65.40" }, time: { text: "1:05", title: "recorded 10:00 · 2026-02-03T10:00:00Z" } });
    expect(model({ compTime: null })).toMatchObject({ cls: "", time: { text: "–" }, title: expect.stringContaining("nowhere to jump") as string });
  });
  it("an edit reverts, an ignore comes back", () => {
    expect(model({ entryId: "e", revert: { ok: false } }).revert).toEqual({ title: "can't revert this entry — use undo", why: "use undo" });
    expect(model({ entryId: "e", revert: { ok: true } }, false).revert).toBeNull();
    expect(model({ kind: "ignore", rule: "tau-filler", s0: 1, s1: 2 }).dismiss).toMatchObject({ label: "Unignore", on: false });
    expect(model({ kind: "ignore" }).dismiss).toBeNull();
    expect(new Set((["resolve", "manual", "ignore"] as const).map((kind) => model({ kind }).sev?.glyph)).size).toBe(3);
  });
});

it("tombstoneModel offers the undo only for a row an edit resolved", () => {
  const t = (ignored: boolean, undo: boolean) => tombstoneModel(um(), words, { ignored, undo });
  expect(t(false, true)).toMatchObject({ notes: [{ text: "✓ resolved" }], revert: { title: expect.stringContaining("undo") as string } });
  expect(t(true, true)).toMatchObject({ notes: [{ text: "✗ ignored" }], revert: null });
  expect(t(false, false).revert).toBeNull();
});
