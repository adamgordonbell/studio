/** history-lines.test.ts — which rows of History are one line, what the line is called, and what it offers. */
import { describe, expect, it } from "vitest";
import { asComp } from "../lib/clock-types.js";
import { asSeqRefId } from "../lib/id-types.js";
import { historyLines, type RunLine } from "../lib/fst/history-lines.js";
import { batchesOf } from "../lib/fst/history-runs.js";
import { buildActionRow, type ActionEntry } from "../lib/fst/resolved.js";
import type { HistoryRow } from "../lib/fst/routes.js";
import { historyRowModel, historyRunModel } from "../lib/fst/row-model.js";

const row = (op: string, more: Partial<ActionEntry> = {}): ActionEntry => ({ ...buildActionRow({ op, at: "2026-01-01T10:00:00Z", by: { by: "edits", edits: [{ type: "rebuildSequenceAlignment", sequenceMediaRefId: asSeqRefId("s") }] } }, null), ...more }) as ActionEntry;
const run = (id: string, n: number, more: Partial<ActionEntry>, op = "edit-comp trim") => Array.from({ length: n }, () => row(op, { runStamp: { id }, ...more }));
const back = (rows: ActionEntry[], id: string, more: Partial<ActionEntry> = { maker: "editor" }) => rows.map((e) => row(`revert:${e.op}`, { reverts: e.id, runStamp: { id }, ...more }));
const prints = { tracks: ["", 0], seq: {}, comps: {} } as never;

describe("which run a row is shown under", () => {
  const names = (log: ActionEntry[]) => Object.fromEntries([...batchesOf(log)].map(([id, b]) => [id, [b.by, b.of]]));
  it("a command's, by its name; an edit of the editor's is no run, however many rows it left", () => {
    expect(names([...run("a", 3, { maker: { command: "edit-comp" } }), ...run("b", 2, { maker: "editor" }, "redact"), row("trim")])).toEqual({ a: ["edit-comp", 3] });
  });
  it("one from before rows said who made them: only where the row holds the text from before the run, as a command's does", () => {
    const [first, ...rest] = run("a", 3, {}, "redact-bleeds");
    expect(names([{ ...first, runStamp: { id: "a", pre: prints } }, ...rest, ...run("b", 1, {}, "trim")])).toEqual({ a: ["redact-bleeds", 3] });
  });
  it("an undo of several goes by what it undid, and the undo of that as its being done again; an undo of one is no run", () => {
    const a = run("a", 2, { maker: { command: "edit-comp" } }), b = back(a, "b"), c = back(b, "c");
    expect(names([...a, ...b, ...c, ...back([row("trim")], "d")])).toEqual({ a: ["edit-comp", 2], b: ["↩ edit-comp", 2], c: ["↪ edit-comp", 2] });
  });
});

const batch = { id: "a", by: "edit-comp", of: 3 };
const shown = (compTime: number | null, more: Partial<HistoryRow> = {}): HistoryRow => ({ at: "2026-01-01T10:00:00Z", op: "edit-comp trim", kind: "manual", message: "m", compTime: compTime === null ? null : asComp(compTime), entryId: String(compTime), revert: { ok: true }, seconds: 1, batch, ...more }) as HistoryRow;
const only = (rows: HistoryRow[]): RunLine => { const [l, ...more] = historyLines(rows); expect(more).toEqual([]); if (l.kind !== "run") throw new Error("no run"); return l; };

describe("the lines", () => {
  it("a run stands where its newest row does, with all its rows, though another edit lies between them", () => {
    const [a, b, mine, c] = [shown(9), shown(65), shown(1, { batch: undefined, entryId: "mine" }), shown(null)];
    const lines = historyLines([a, b, mine, c]);
    expect(lines).toEqual([expect.objectContaining({ kind: "run", rows: [a, b, c], plays: [9, 65], undone: 0, revert: { ok: true } }), mine]);
  });
  it("a command's single edit is a line as any other, and says whose it is", () => {
    const e = shown(1, { op: "trim", batch: { id: "a", by: "edge", of: 1 } });
    expect(historyLines([e])).toEqual([e]);
    expect(historyRowModel(e, { edit: true, recorded: "" }).tags.map((t) => t.text)).toEqual(["trim", "› edge"]);
  });
  it("its undo is offered while any of it can be taken back; when none can, the reason is said", () => {
    const [no, gone] = [{ revert: { ok: false, reason: "moved" } }, { revert: { ok: false, reason: "undone", undone: true as const } }];
    expect(only([shown(1, gone), shown(2, no), shown(3)])).toMatchObject({ undone: 1, revert: { ok: true } });
    expect(only([shown(1, gone), shown(2, no)]).revert).toEqual(no.revert);
    expect(only([shown(1, gone), shown(2, gone)])).toMatchObject({ undone: 2, revert: gone.revert });
  });
  it("reads as badges, with a glyph before any colour, and the rest on hover", () => {
    const l = only([shown(65), shown(9, { op: "edit-comp remove" }), shown(70, { revert: { ok: false, reason: "undone", undone: true as const } })]);
    const m = historyRunModel({ ...l, batch: { ...batch, of: 5 } }, { edit: true, open: false, recorded: ["10:00", "10:01"] });
    expect([m.sev?.glyph, m.time.text, m.message, ...m.tags.map((t) => t.text), ...m.notes.map((t) => t.text)]).toEqual(["▸", "0:09–1:10", "trim ×2 · remove", "› edit-comp ×5", "↩ 1/3", "+2"]);
    expect(m.time.title).toContain("10:00 to 10:01");
    expect(historyRunModel(l, { edit: true, open: true, recorded: ["", ""] })).toMatchObject({ sev: { glyph: "▾" }, revert: { title: expect.any(String) as string } });
    expect(historyRunModel(only([shown(1, { revert: { ok: false, reason: "undone", undone: true } })]), { edit: true, open: false, recorded: ["", ""] }).revert, "all undone: the badge says it").toBeNull();
    expect(historyRunModel(l, { edit: false, open: true, recorded: ["", ""] }).revert).toBeNull();
  });
});
