/** client-edits-refused.test.ts — a write the server turns down leaves the view where it was. */
import { beforeEach, expect, it, vi } from "vitest";
import { createEditsController, type EditsDeps } from "../client/edits-controller.js";
import { register, exec } from "../client/registry.js";
import { store } from "../client/store.js";
import { asComp } from "../client/time.js";
import { rowCommand } from "../lib/fst/row-command.js";
import type { FindingRow } from "../lib/fst/routes.js";
import { PANEL } from "../lib/fst/row-policy.js";
import type { WriteName } from "../lib/fst/write-request.js";

const hint = { textContent: "", style: { color: "" }, classList: { toggle: () => false } };
const moved = vi.fn(), armed = vi.fn();
const asked: string[] = [];
let last: { op: WriteName; ok: boolean; error?: string };

vi.stubGlobal("document", { querySelector: (q: string) => (q === "#hint" ? hint : null) });
vi.stubGlobal("fetch", (url: string) => {
  asked.push(url);
  return Promise.resolve(new Response(JSON.stringify(url === "/edit-state" ? { last } : { queued: true })));
});
const nothing = (): void => {};
const deps: EditsDeps = {
  loadSegs: () => Promise.resolve(), loadDoc: () => Promise.resolve(), renderWarnings: nothing, EDIT: true,
  clearSel: nothing, draw: nothing, drawSrc: nothing, segAtBiasAfter: () => 0, ensureVisible: moved, startAt: nothing,
  dropAudioWindows: () => ({ wasPlaying: false, resumeAt: asComp(0) }), renderProbs: nothing, buildChips: nothing, pvRecheckHint: () => "",
};
register(createEditsController(deps).widget);
register({ id: "fake", mount: nothing, commands: [{ id: "aud.arm", run: armed }] });

beforeEach(() => {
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
  expect(asked.filter((a) => a === "/edit-state")).toHaveLength(1);
});
