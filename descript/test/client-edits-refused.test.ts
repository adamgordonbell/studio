/** client-edits-refused.test.ts — the edit surface over the page's sync state (client/edits-controller.ts):
 *  a write the server turns down leaves the view where it was, and writes go out in the order they were made. */
import { beforeEach, expect, it, vi } from "vitest";
import { createEditsController, type EditsDeps } from "../client/edits-controller.js";
import { register, exec } from "../client/registry.js";
import { store } from "../client/store.js";
import { hashDocAsync } from "../lib/hash-doc.js";
import { shown } from "../lib/fst/page-sync.js";
import { tierEdit } from "./ui-edit-slice.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { asComp } from "../client/time.js";
import { rowCommand } from "../lib/fst/row-command.js";
import type { FindingRow } from "../lib/fst/routes.js";
import { PANEL } from "../lib/fst/row-policy.js";
import type { WriteName } from "../lib/fst/write-request.js";

const hint = { textContent: "", style: { color: "" }, classList: { toggle: () => false } };
const moved = vi.fn(), armed = vi.fn();
const asked: string[] = [];
/** the edit routes' answers, when a test holds them back */
let hold: ((url: string) => Promise<Response>) | null = null;
let warned = 0;
let last: { op: WriteName; ok: boolean; error?: string };

vi.stubGlobal("document", { querySelector: (q: string) => (q === "#hint" ? hint : null) });
vi.stubGlobal("fetch", (url: string) => {
  asked.push(url);
  if (hold && !url.startsWith("/edit-state")) return hold(url);
  return Promise.resolve(new Response(JSON.stringify(url === "/edit-state?write=w7" ? { last, avail: {}, head: { projectId: "p", seq: 5, hash: "h" } } : { queued: true, ticket: "w7" })));
});
const nothing = (): void => {};
const deps: EditsDeps = {
  fetchDoc: () => new Promise(nothing), savedCopy: () => Promise.resolve(null), offlineEdits: false, loadLint: nothing, goTo: nothing, redraw: () => Promise.resolve(), neverLoaded: nothing, block: nothing, renderWarnings: () => { warned++; }, EDIT: true,
  clearSel: nothing, draw: nothing, drawSrc: nothing, segAtBiasAfter: () => 0, ensureVisible: moved,
  dropAudioWindows: () => nothing, renderProbs: nothing, rowChanged: nothing, buildChips: nothing, pvRecheckHint: () => "",
};
register(createEditsController(deps).widget);
register({ id: "fake", mount: nothing, commands: [{ id: "aud.arm", run: armed }] });

const base = tierEdit();
beforeEach(() => {
  hold = null; warned = 0;
  store.state.sync.page = { at: "level", project: "p", asked: 1, base: { seq: 5, hash: "h", doc: base }, asks: [] };
  moved.mockClear(); armed.mockClear(); failed.mockClear(); asked.length = 0;
  store.state.sync.optimistic = {};
  store.state.sync.editAvail = { undo: true, redo: false };
  store.state.view.total = asComp(100);
});
const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 20));
/** A merge row's action as the panel sends it; `failed` puts the row back on the list. */
const failed = vi.fn();
function merge(): void {
  const cmd = rowCommand({ rule: "tau-contiguous-split", message: "m", headTauId: "t1", compTime: asComp(40) } satisfies FindingRow, { kind: "merge" }, [], "c", PANEL);
  if ("refused" in cmd) throw new Error(cmd.why);
  exec("edit.row", { cmd, failed });
}

it("a merge that lands shows its seam; a refused one says why and stays put", async () => {
  last = { op: "merge", ok: true };
  merge(); await settled();
  expect(moved).toHaveBeenCalledWith(40);
  expect(failed).not.toHaveBeenCalled();
  moved.mockClear();
  last = { op: "merge", ok: false, error: "that seam is gone" };
  merge(); await settled();
  expect(moved).not.toHaveBeenCalled();
  expect(hint.textContent).toBe("merge refused: that seam is gone");
  expect(failed, "the row goes back on the list").toHaveBeenCalledOnce();
});

it("a refused delete arms nothing", async () => {
  last = { op: "delete-range", ok: false, error: "nothing there" };
  store.state.selection.foldSel = { t0: asComp(10), t1: asComp(12) };
  exec("edit.deleteSel"); await settled();
  expect([armed.mock.calls, moved.mock.calls]).toEqual([[], []]);
  expect(hint.textContent).toBe("delete-range refused: nothing there");
});

it("a batch asks how it went once, and says what it did or why not", async () => {
  last = { op: "trim-silence", ok: false, error: "head moved" };
  exec("edit.trimSilence"); await settled();
  expect(hint.textContent).toBe("trim-silence refused: head moved");
  expect(asked.filter((a) => a.startsWith("/edit-state"))).toEqual(["/edit-state?write=w7"]);
});

/** Two seconds of the composition, deleted here at once. */
const cut = (): void => {
  store.state.sync.optimistic = { "delete-range": true };
  store.state.sync.editAvail = { undo: false, redo: false }; // no History row yet
  store.state.view.comp = COMP;
  store.state.selection.foldSel = { t0: asComp(10), t1: asComp(12) };
  exec("edit.deleteSel");
};
/** What a page that has nothing out shows, and under which number. */
const held = (): unknown[] => { const { page } = store.state.sync; return [page.at, page.at === "level" && page.base.seq]; };

it("undo pressed right after an edit goes out after it, when that is answered; so does a second edit", async () => {
  const answers: ((r: Response) => void)[] = [];
  hold = () => new Promise((r) => answers.push(r));
  last = { op: "undo", ok: true };
  cut(); const first = shown(store.state.sync.page);
  cut(); const second = shown(store.state.sync.page);
  expect([first === base, second === first, asked]).toEqual([false, false, ["/edit/delete-range"]]);
  exec("edit.undo"); // with no row to undo yet: there will be one by the time it is its turn
  const confirm = async (doc: typeof first, seq: number): Promise<void> => {
    answers.shift()?.(new Response(JSON.stringify({ ok: true, op: "delete-range", ticket: "w", undo: 1, seq, hash: await hashDocAsync(doc!.doc) })));
    await settled();
  };
  await confirm(first, 6);
  expect(asked).toEqual(["/edit/delete-range", "/edit/delete-range"]);
  await confirm(second, 7);
  expect(asked).toEqual(["/edit/delete-range", "/edit/delete-range", "/undo"]);
});

it("an edit another tab got ahead of is taken back, with the alarm; one made while the server is at our own write is not sent", async () => {
  hold = () => Promise.resolve(new Response(JSON.stringify({ error: "head moved", projectId: "p", seq: 6, hash: "x" }), { status: 409 }));
  cut(); await settled();
  expect([shown(store.state.sync.page) === base, warned]).toEqual([true, 1]);
  asked.length = 0;
  store.state.sync.page = { at: "level", project: "p", asked: 1, base: { seq: 5, hash: "h", doc: base }, asks: [{ id: -1, op: "merge", audio: false }] };
  cut(); await settled();
  expect([asked, warned, hint.textContent]).toEqual([[], 1, "delete-range not made: the server is still at the merge before it"]);
});

it("an edit the server makes the same is on the head at once", async () => {
  let answer: (r: Response) => void = nothing;
  hold = () => new Promise((r) => { answer = r; });
  cut();
  answer(new Response(JSON.stringify({ ok: true, op: "delete-range", ticket: "w", undo: 1, seq: 6, hash: await hashDocAsync(shown(store.state.sync.page)!.doc) })));
  await settled();
  expect([...held(), store.state.sync.editAvail.undo]).toEqual(["level", 6, true]);
});
