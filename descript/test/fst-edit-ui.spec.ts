/**
 * fst-edit-ui.spec.ts — Layer 2 of the FST-editing hard gate.
 *
 * Boots fst-serve on the ep122 UI-edit fixture with --allow-write (playwright.config.ts),
 * drives the REAL affordances in a real browser — a mouse drag of a clip edge to trim, the
 * Problems-row "Redact {track}" / "Remove {filler}" actions, a per-track drag-to-redact in the
 * source view, and undo/redo — and asserts the outcome through the same /doc + shared
 * derive + /lint the UI uses.
 *
 * The editor is eventually-consistent: an edit POST returns immediately (the commit + a fast
 * in-memory relint run in the background), and the client auto-refreshes when /edit-state
 * settles. So the assertions POLL the live lint/segments rather than reading them right after
 * the click.
 *
 * OFFLINE (playwright.config.ts, docs/fst-offline-plan.md): each worker has its own
 * `fst-serve --offline` on the saved fixture, and every test starts from a reset — so tests are
 * independent and run in parallel. Nothing here reaches Descript; the live smoke tests are
 * test/fst-live-smoke.spec.ts.
 */

import type { Page, APIRequestContext } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";
import * as INV from "./fst-edit-invariants.js";
import { COMP, SETTLE, getLintRows, editState, redactOthers, freeFillers, type LintIssue } from "./fst-e2e-helpers.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { deriveView } from "../client/derive.js";
import type { DescriptDocument } from "../lib/types.js";
import type { ViewSegment } from "../lib/fst/types.js";


interface Seg {
  type: string;
  tauId?: string;
  sourceStart?: number;
  sourceEnd?: number;
  outStart?: number;
  outEnd?: number;
  // layout fields exist only on the page-side segs (window.__fst()), not the derived view
  x?: number;
  w?: number;
}
/** Page-side segs (window.__fst().segs) always carry canvas layout. */
type PageSeg = Seg & { x: number; w: number };

// ─── The one typed window alias ─────────────────────────────────────────────────────────
// The page exposes frozen Playwright hooks (client/main.ts: __fst/__src/__srcFocusAt/__previewAB).
// Their shapes live here ONCE; every closure handed to page.evaluate casts `window as FstWin`
// (types are erased before Playwright serializes the closure, so the alias is free at runtime).
interface AudState { range: [number, number] | null; core: [number, number] | null; stopAtC: number | null; stoppedAtEnd: boolean; loop: boolean;
  source: "lint" | "gutter" | "splice" | "zundo" | null; hasFinding: boolean;
  finding: { rule: string; speaker: string; srcStart: number; srcEnd: number; text?: string } | null }
interface FstSnap { comp: string; scrollX: number; pxps: number; total: number; playing: boolean; headC: number;
  reality: { active: boolean; lastPath: "client" | "element" | null };
  aud: AudState; segs: PageSeg[];
  foldSel: { t0: number; t1: number } | null;
  laneSel: { lane: number; name?: string; ref?: string; s0: number; s1: number } | null }
interface SrcSnap { w0: number; w1: number; sel: unknown;
  rect: { left: number; top: number; width: number; height: number };
  lanes: { NT: number; names: string[]; cssH: number; rulerCss: number; cuts: number[]; laneCuts: number[][]; taus: [number, number][][];
    silencePv?: { s0: number; s1: number }[] | null } }
type FstWin = Window & typeof globalThis & {
  __fst(): FstSnap;
  __src(): SrcSnap;
  __srcFocusAt(t: number, px?: number): { w0: number; w1: number };
  __state(): { problems: { markers: { t: number }[] } };
  __audMaxHead?: number;
};


async function getSegments(req: APIRequestContext): Promise<Seg[]> {
  // Read through the new data plane the same way the client does: whole doc + shared derive.
  const r = await req.get(`/doc?comp=${COMP}`);
  expect(r.ok()).toBeTruthy();
  const dd = (await r.json()) as { doc: DescriptDocument };
  const rp = resolveProject(dd.doc);
  const rc =
    rp.compositions.find((c) => (c.composition.name ?? "?") === COMP) ??
    rp.compositions.find((c) => (c.composition.name ?? "?").toLowerCase().includes(COMP.toLowerCase()));
  expect(rc, `composition ${COMP} present in /doc`).toBeTruthy();
  return deriveView(rp, rc!, { threshold: 5 }).segments as Seg[];
}

// Peak amplitude of track-0's source over a sequence-time window (fresh server read, not the
// client peak cache) — lets a test assert a span went flat (silenced) or came back (restored).
async function srcAmp(page: Page, s0: number, s1: number): Promise<number> {
  return page.evaluate(async ([a, b]) => {
    const bins = (await fetch(`/peaks?s0=${a}&s1=${b}&n=120&track=0`).then((r) => r.json())) as [number, number][];
    return bins.reduce((m, x) => Math.max(m, Math.abs(x[0]), Math.abs(x[1])), 0);
  }, [s0, s1]);
}

/** A problems row picked by what it IS (rule, state, finding length), never by position — the
 *  rows carry data-rule / data-state / data-dur / data-t (client/widgets/problems.ts). Returns
 *  the first visible match in table order. */
async function row(
  page: Page,
  want: { rule?: string | RegExp; state?: "open" | "done" | "ignored"; minDur?: number; maxDur?: number; cat?: string },
) {
  const rows = page.locator("#probbody tr");
  await expect(rows.first()).toBeVisible();
  // jump rides as a "1"/"" string so the whole record is string-valued (dataset's shape)
  const attrs = await rows.evaluateAll((trs): Record<string, string | undefined>[] =>
    trs.map((tr) => ({ ...(tr as HTMLElement).dataset, jump: tr.classList.contains("jump") ? "1" : "" })),
  );
  const idx = attrs.findIndex((a) => {
    if (!a.jump || !a.rule) return false;
    if (want.rule && !(typeof want.rule === "string" ? a.rule === want.rule : want.rule.test(a.rule))) return false;
    if (want.state && a.state !== want.state) return false;
    if (want.cat && a.cat !== want.cat) return false;
    const dur = a.dur != null ? Number(a.dur) : NaN;
    if (want.minDur != null && !(dur >= want.minDur)) return false;
    if (want.maxDur != null && !(dur <= want.maxDur)) return false;
    return true;
  });
  expect(idx, `a problems row matching ${JSON.stringify(want, (_k, v) => (v instanceof RegExp ? String(v) : v))}`).toBeGreaterThanOrEqual(0);
  return rows.nth(idx);
}

/** A row whose lint click arms the band EXACTLY (no widening, no loop): over the 1s
 *  SHORT_FINDING threshold in COMP time, and short enough to play through quickly. A filler's
 *  comp span is its word, so its length is the source length; a seam's or a silence's isn't
 *  (they arm widened + looping — client/widgets/fold.ts jumpToProblem). The fixture has two
 *  (1.06s, 1.31s). */
const EXACT_ARM = { rule: "tau-filler", minDur: 1, maxDur: 4 };

// Wait until the page's canvas layout has been computed (segments loaded + laid out).
async function waitReady(page: Page): Promise<void> {
  await page.waitForFunction(() => typeof (window as FstWin).__fst === "function" && (window as FstWin).__fst().segs.length > 0);
  // the panel opens on the Fix tier; these tests drive fillers and bleeds side by side
  await page.locator("#typefilter .tierseg .segbtn", { hasText: "All" }).click();
  await expect(page.locator("#probbody tr").first()).toBeVisible();
}

// The mute row these tests click (a tau-cut-sound row with a Redact button: tr.redact) comes from
// two true bleeds added to a copy of the fixture (test/ui-edit-bleed.ts; held to exactly that one
// row by test/ui-edit-bleed.test.ts — the other bleed has a spread on offer instead).
test.use({ bleeds: true });

test.describe("FST inline editor — real-browser drag + actions", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await waitReady(page);
  });


  test("trim: dragging a clip's right edge inward shortens the comp + the clip's sourceEnd, undo restores", async ({
    page,
    request,
  }) => {
    const before = await getSegments(request);
    const totalBefore = INV.compTotal(before as unknown as ViewSegment[]);

    const target = await page.evaluate(() => {
      const st = (window as FstWin).__fst();
      const c = document.querySelector("#fold") as HTMLCanvasElement;
      const r = c.getBoundingClientRect();
      for (const s of st.segs) {
        if (s.type !== "kept") continue;
        const screenRight = s.x + s.w - st.scrollX;
        if (screenRight > 100 && screenRight < r.width - 30 && s.w > 120) {
          return { tauId: s.tauId, sourceEnd: s.sourceEnd, x: r.left + screenRight, y: r.top + 130 };
        }
      }
      return null;
    });
    expect(target, "a kept clip with a visible right edge").toBeTruthy();

    const trimResp = page.waitForResponse((r) => r.url().includes("/edit/trim"));
    await page.mouse.move(target!.x, target!.y);
    await page.mouse.down();
    await page.mouse.move(target!.x - 60, target!.y, { steps: 12 }); // drag the edge ~60px inward
    await page.mouse.up();
    expect((await trimResp).ok()).toBeTruthy();

    // eventually-consistent: poll until the trimmed clip's sourceEnd came in + comp shrank
    await expect
      .poll(async () => {
        const after = await getSegments(request);
        const clip = (after as Seg[]).find((s) => s.type === "kept" && s.tauId === target!.tauId);
        return clip ? clip.sourceEnd! : 1e9;
      }, { timeout: SETTLE })
      .toBeLessThan(target!.sourceEnd! - 0.02);
    expect(INV.compTotal((await getSegments(request)) as unknown as ViewSegment[])).toBeLessThan(totalBefore - 0.02);
    expect(INV.noTextDrift(await getLintRows(request)).ok, "trim introduced tau-text-drift").toBeTruthy();

    // undo via the toolbar button restores the clip's edge
    await page.locator("#undoBtn").click();
    await expect
      .poll(async () => {
        const restored = await getSegments(request);
        const back = (restored as Seg[]).find((s) => s.type === "kept" && s.tauId === target!.tauId);
        return back ? Math.abs(back.sourceEnd! - target!.sourceEnd!) : 1e9;
      }, { timeout: SETTLE })
      .toBeLessThan(0.02);
  });

  // The server side of these actions (the row clears on relint, no text-drift, revert and
  // redo round trips, history order) is checked without a browser in fst-server-api.test.ts.
  // Here: the button sends its row's edit, and the table drops the row.
  test("row actions: Redact sends the bleed's track + span, Remove sends the filler's span; each row leaves the table", async ({ page }) => {
    // Redact on a cut-sound row with a mute on offer (tr.redact) — crosstalk/continuer rows carry
    // identical "Redact {speaker}" buttons, so scope by the row, not the button name.
    const bleed = page.locator("#probbody tr.redact").first();
    const bleedKey = await bleed.getAttribute("data-key");
    const [mute] = redactOthers(await getLintRows(page.request))[0].mutes!;
    const redactReq = page.waitForRequest((r) => r.url().includes("/edit/redact"));
    await bleed.getByRole("button", { name: /^Redact / }).click();
    const rb = JSON.parse((await redactReq).postData() ?? "{}") as { speaker?: string; s0?: number; s1?: number };
    // the request names the row's mute: their track, over their sound at the cut
    expect(rb.speaker, "redact names the bleeding track").toBe(mute.speaker);
    expect(rb.s0!.toFixed(3)).toBe(mute.s0.toFixed(3));
    expect(rb.s1!.toFixed(3)).toBe(mute.s1.toFixed(3));
    await expect(page.locator(`#probbody tr[data-key="${bleedKey}"]`), "the redacted row leaves the To do table").toHaveCount(0, { timeout: SETTLE });

    // Remove on a FREE filler — near fillers carry a listen-first "Remove … (near)" instead
    const filler = await row(page, { rule: "tau-filler", cat: "free" });
    const fillerKey = await filler.getAttribute("data-key");
    const cutReq = page.waitForRequest((r) => r.url().includes("/edit/cut"));
    await filler.getByRole("button", { name: /^Remove / }).click();
    const cb = JSON.parse((await cutReq).postData() ?? "{}") as { comp?: string; s0?: number; s1?: number };
    expect(cb.comp).toBe(COMP);
    expect(cb.s1! - cb.s0!, "remove cuts the filler's span").toBeGreaterThan(0);
    await expect(page.locator(`#probbody tr[data-key="${fillerKey}"]`), "the removed row leaves the To do table").toHaveCount(0, { timeout: SETTLE });
  });

  test("redo: undo then redo re-applies the edit", async ({ page, request }) => {
    expect(redactOthers(await getLintRows(request)).length).toBe(1);

    // redact one track (scope to the mute row — see the redact test above)
    await page.locator("#probbody tr.redact").first().getByRole("button", { name: /^Redact / }).click();
    await expect.poll(async () => redactOthers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(0);

    // undo → the row is back, redo enabled. The POST must carry {baseSeq}: ⌘Z is an OPTIMISTIC write
    // now — it applies the revert plan the server shipped with `avail` locally, at 0ms, and the
    // baseSeq is what the server CASes against before confirming with {seq,hash}. Without it the
    // undo silently fell back to the ~600ms refetch path and this test would still pass.
    const undoReq = page.waitForRequest((r) => r.url().includes("/undo"));
    await page.locator("#undoBtn").click();
    expect(
      (JSON.parse((await undoReq).postData() ?? "{}") as { baseSeq?: number }).baseSeq,
      "undo took the round-trip path — no baseSeq in the POST",
    ).toEqual(expect.any(Number));
    await expect.poll(async () => redactOthers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(1);
    await expect(page.locator("#redoBtn")).toBeEnabled();

    // redo → redact re-applied, the row gone again
    // The answer comes once the redo's turn does, behind the undo's relint: seconds, more on a busy machine.
    // No limit of its own (it would take the 20 s a click has); the test's still ends it.
    const redoResp = page.waitForResponse((r) => r.url().includes("/redo"), { timeout: 0 });
    await page.locator("#redoBtn").click();
    expect((await redoResp).ok()).toBeTruthy();
    await expect.poll(async () => redactOthers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(0);
  });

  test("Done view: ↩ revert on a resolved redact sends /edit/revert for that entry", async ({ page, request }) => {
    // make the edit through the API — this test is about the Done view's button
    const r = (await (await request.get(`/lint?comp=${COMP}`)).json()).issues.find((i: LintIssue) => i.rule === "tau-cut-sound" && i.redact);
    const [m] = r.mutes!;
    expect((await request.post("/edit/redact", { data: { clock: "track", track: { by: "name", name: m.speaker }, s0: m.s0, s1: m.s1 } })).ok()).toBeTruthy();
    // one redact can resolve more than one finding, each its own entry — any of them is "this redact"
    const resolved = async (): Promise<LintIssue[]> =>
      ((await (await request.get(`/lint?comp=${COMP}`)).json()).issues as LintIssue[]).filter((i) => i.resolved && i.resolvedOp === "redact" && i.entryId);
    await expect.poll(async () => (await resolved()).some((i) => i.revert?.ok === true), { timeout: SETTLE }).toBe(true);
    const entryIds = (await resolved()).map((i) => i.entryId);

    await page.locator("#doneView").click();
    await expect(page.locator("#sortToggle"), "Done opens with what was done last on top").toHaveText("sort: edit time");
    const revertBtn = page.locator("#probbody button:not([disabled])", { hasText: "↩ revert" }).first();
    await expect(revertBtn).toBeVisible({ timeout: SETTLE });
    const revertReq = page.waitForRequest((q) => q.url().includes("/edit/revert"));
    await revertBtn.click();
    expect(entryIds, "the button reverts an entry of THAT redact").toContain((JSON.parse((await revertReq).postData() ?? "{}") as { id?: string }).id);
  });

  test("History view: the table swaps to the action feed, newest first; To do brings the lint rows back", async ({ page, request }) => {
    const r = (await (await request.get(`/lint?comp=${COMP}`)).json()).issues.find((i: LintIssue) => i.rule === "tau-cut-sound" && i.redact);
    const [m] = r.mutes!;
    expect((await request.post("/edit/redact", { data: { clock: "track", track: { by: "name", name: m.speaker }, s0: m.s0, s1: m.s1 } })).ok()).toBeTruthy();
    await expect.poll(async () => page.locator("#historyChip").count(), { timeout: SETTLE }).toBeGreaterThan(0);
    await page.locator("#historyChip").click();
    await expect(page.locator("#probbody tr").first()).toContainText(/redact/, { timeout: SETTLE });
    await expect(page.locator("#probtitle")).toContainText(/action/);
    await page.locator("#todoView").click();
    await expect(page.locator("#probtitle")).not.toContainText(/action/);
  });

  test("source-view cut drag: grabbing a cut line + dragging redacts just that track", async ({ page, request }) => {
    const undoBefore = (await editState(request)).undo;

    // select a kept clip so the source panel renders its track lanes + cut lines
    await page.evaluate(() => {
      const st = (window as FstWin).__fst();
      const c = document.querySelector("#fold") as HTMLCanvasElement;
      const r = c.getBoundingClientRect();
      const s = st.segs.find((x) => x.type === "kept" && x.w > 80)!; // the fixture always has one
      const px = s.x + s.w / 2 - st.scrollX;
      c.dispatchEvent(new MouseEvent("click", { clientX: r.left + px, clientY: r.top + 130, bubbles: true }));
    });
    // wait for the source lanes + cut lines to be laid out
    await page.waitForFunction(() => {
      const s = (window as FstWin).__src?.();
      return s && s.lanes && s.lanes.NT > 0 && s.w1 > s.w0 && s.lanes.cuts && s.lanes.cuts.length;
    });

    // Widen the source window (low px/s) so many cut lines are in view, then pick a lane-0
    // cut with ≥0.8s tau room whose 0.6s sweep span actually carries audio (the fixture has
    // many already-silenced stretches). Scanning loudness via /peaks makes the later
    // "goes flat" assertion meaningful. Sweep 0.6s; clamped to the tau, stays legal.
    await page.evaluate(() => { const s = (window as FstWin).__src(); (window as FstWin).__srcFocusAt((s.w0 + s.w1) / 2, 12); });
    await page.waitForTimeout(150);
    const drag = await page.evaluate(async () => {
      const s = (window as FstWin).__src();
      const span = s.w1 - s.w0;
      const x = (t: number) => s.rect.left + ((t - s.w0) / span) * s.rect.width;
      const laneCss = (s.lanes.cssH - s.lanes.rulerCss) / s.lanes.NT;
      const yMid = s.rect.top + s.lanes.rulerCss + laneCss * 0.5; // lane 0 mid-height
      const taus0 = (s.lanes.taus[0] || []) as [number, number][];
      const tauAt = (t: number) => taus0.find(([lo, hi]) => lo - 1e-6 <= t && t <= hi + 1e-6);
      const amp = async (a: number, b: number) =>
        ((await fetch(`/peaks?s0=${a}&s1=${b}&n=120&track=0`).then((r) => r.json())) as [number, number][])
          .reduce((m, bn) => Math.max(m, Math.abs(bn[0]), Math.abs(bn[1])), 0);
      for (const cut of s.lanes.cuts as number[]) {
        const tau = tauAt(cut);
        if (!tau || tau[1] - cut < 0.8) continue;
        const to = cut + 0.6;
        if (cut < s.w0 || to > s.w1) continue; // both ends in view (so the drag has screen coords)
        if ((await amp(cut + 0.1, to - 0.1)) > 0.03) return { lane0: s.lanes.names[0], xCut: x(cut), xTo: x(to), y: yMid, cut, to };
      }
      return null;
    });
    expect(drag, "found a lane-0 cut line with audible tau room to sweep").not.toBeNull();

    // hovering the cut line should flip the cursor to ew-resize (parity with the top bar)
    await page.mouse.move(drag!.xCut, drag!.y);
    await expect.poll(() => page.evaluate(() => (document.querySelector("#src") as HTMLElement).style.cursor)).toBe("ew-resize");

    const redactResp = page.waitForResponse((r) => r.url().includes("/edit/redact"));
    await page.mouse.down();
    await page.mouse.move(drag!.xTo, drag!.y, { steps: 10 });
    await page.mouse.up();
    const resp = await redactResp;
    expect(resp.ok(), `cut-drag redact POST ok (${resp.status()})`).toBeTruthy();

    // the edit committed: an undo became available, and no text-drift was introduced
    await expect.poll(async () => (await editState(request)).undo, { timeout: SETTLE }).toBeGreaterThan(undoBefore);
    expect(INV.noTextDrift(await getLintRows(request)).ok, "cut-drag redact introduced tau-text-drift").toBeTruthy();

    // the UI must actually update: the silenced INTERIOR on that track now reads as flat
    // (readSeqWindow zeroes the new gain:0 spacer; the edit rebuilds the source model that
    // /peaks reads). Measure the interior to avoid boundary-bin bleed. Poll — reload is async.
    await expect
      .poll(
        async () =>
          page.evaluate(async ([s0, s1]) => {
            const bins = (await fetch(`/peaks?s0=${s0}&s1=${s1}&n=120&track=0`).then((r) => r.json())) as [number, number][];
            return bins.reduce((m, b) => Math.max(m, Math.abs(b[0]), Math.abs(b[1])), 0);
          }, [drag!.cut + 0.1, drag!.to - 0.1]),
        { timeout: SETTLE },
      )
      .toBeLessThan(0.01);
  });

  test("source-view: dragging a removed-band edge back RESTORES audio (the reverse of redact)", async ({ page, request }) => {
    const undoBefore = (await editState(request)).undo;

    // select a kept clip → source lanes + cut lines
    await page.evaluate(() => {
      const st = (window as FstWin).__fst();
      const c = document.querySelector("#fold") as HTMLCanvasElement;
      const r = c.getBoundingClientRect();
      const s = st.segs.find((x) => x.type === "kept" && x.w > 80)!; // the fixture always has one
      const px = s.x + s.w / 2 - st.scrollX;
      c.dispatchEvent(new MouseEvent("click", { clientX: r.left + px, clientY: r.top + 130, bubbles: true }));
    });
    await page.waitForFunction(() => {
      const s = (window as FstWin).__src?.();
      return s && s.lanes && s.lanes.NT > 0 && s.w1 > s.w0 && s.lanes.cuts && s.lanes.cuts.length;
    });
    await page.evaluate(() => { const s = (window as FstWin).__src(); (window as FstWin).__srcFocusAt((s.w0 + s.w1) / 2, 12); });
    await page.waitForTimeout(150);

    // find a loud lane-0 cut with ≥0.9s tau room — same selection the cut-drag redact uses
    const tgt = await page.evaluate(async () => {
      const s = (window as FstWin).__src();
      const span = s.w1 - s.w0;
      const x = (t: number) => s.rect.left + ((t - s.w0) / span) * s.rect.width;
      const laneCss = (s.lanes.cssH - s.lanes.rulerCss) / s.lanes.NT;
      const y = s.rect.top + s.lanes.rulerCss + laneCss * 0.5;
      const taus0 = (s.lanes.taus[0] || []) as [number, number][];
      const tauAt = (t: number) => taus0.find(([lo, hi]) => lo - 1e-6 <= t && t <= hi + 1e-6);
      const amp = async (a: number, b: number) =>
        ((await fetch(`/peaks?s0=${a}&s1=${b}&n=120&track=0`).then((r) => r.json())) as [number, number][])
          .reduce((m, bn) => Math.max(m, Math.abs(bn[0]), Math.abs(bn[1])), 0);
      for (const cut of s.lanes.cuts as number[]) {
        const tau = tauAt(cut);
        if (!tau || tau[1] - cut < 0.9) continue;
        const to = cut + 0.6;
        if (cut < s.w0 || to > s.w1) continue;
        if ((await amp(cut + 0.1, to - 0.1)) > 0.03) return { lane0: s.lanes.names[0], xCut: x(cut), xTo: x(to), y, cut, to };
      }
      return null;
    });
    expect(tgt, "found a lane-0 cut line with audible tau room to redact").not.toBeNull();

    // 1) REDACT [cut, to] — builds the removed band
    const redactResp = page.waitForResponse((r) => r.url().includes("/edit/redact"));
    await page.mouse.move(tgt!.xCut, tgt!.y);
    await page.mouse.down();
    await page.mouse.move(tgt!.xTo, tgt!.y, { steps: 10 });
    await page.mouse.up();
    expect((await redactResp).ok(), "redact POST ok").toBeTruthy();
    // the interior goes flat (the silenced gap now exists)
    await expect.poll(async () => srcAmp(page, tgt!.cut + 0.1, tgt!.to - 0.1), { timeout: SETTLE }).toBeLessThan(0.01);

    // 2) RESTORE: grab the removed band's LEFT edge (= cut) and drag RIGHT 0.3s into the gap.
    // The neighbouring audio tau should grow back, un-silencing [cut, cut+0.3].
    await page.evaluate(() => { const s = (window as FstWin).__src(); (window as FstWin).__srcFocusAt((s.w0 + s.w1) / 2, 12); });
    await page.waitForTimeout(150);
    const rdo = await page.evaluate((cut) => {
      const s = (window as FstWin).__src();
      const span = s.w1 - s.w0;
      const x = (t: number) => s.rect.left + ((t - s.w0) / span) * s.rect.width;
      const laneCss = (s.lanes.cssH - s.lanes.rulerCss) / s.lanes.NT;
      const y = s.rect.top + s.lanes.rulerCss + laneCss * 0.5;
      let best = null as number | null, bd = 9;
      for (const c of ((s.lanes.laneCuts && s.lanes.laneCuts[0]) || []) as number[]) { const d = Math.abs(c - cut); if (d < bd) { bd = d; best = c; } }
      return { edge: best!, xEdge: x(best!), xTo: x(best! + 0.3), y };
    }, tgt!.cut);

    // hovering the removed-band edge flips the cursor to ew-resize (discoverable, like redact)
    await page.mouse.move(rdo.xEdge, rdo.y);
    await expect.poll(() => page.evaluate(() => (document.querySelector("#src") as HTMLElement).style.cursor)).toBe("ew-resize");

    const restoreResp = page.waitForResponse((r) => r.url().includes("/edit/restore"));
    await page.mouse.down();
    await page.mouse.move(rdo.xTo, rdo.y, { steps: 10 });
    await page.mouse.up();
    expect((await restoreResp).ok(), "restore POST ok").toBeTruthy();

    // a second undo became available (redact + restore), no text-drift
    await expect.poll(async () => (await editState(request)).undo, { timeout: SETTLE }).toBeGreaterThan(undoBefore + 1);
    expect(INV.noTextDrift(await getLintRows(request)).ok, "restore introduced tau-text-drift").toBeTruthy();

    // the restored sub-span is LOUD again; the part still inside the gap stays flat
    await expect.poll(async () => srcAmp(page, rdo.edge + 0.05, rdo.edge + 0.22), { timeout: SETTLE }).toBeGreaterThan(0.02);
    expect(await srcAmp(page, rdo.edge + 0.4, rdo.edge + 0.55), "the un-restored remainder stays silenced").toBeLessThan(0.01);
  });

  test("source-view: a spot away from any cut line is not draggable (no illegal drag)", async ({ page }) => {
    await page.evaluate(() => {
      const st = (window as FstWin).__fst();
      const c = document.querySelector("#fold") as HTMLCanvasElement;
      const r = c.getBoundingClientRect();
      const s = st.segs.find((x) => x.type === "kept" && x.w > 80)!; // the fixture always has one
      const px = s.x + s.w / 2 - st.scrollX;
      c.dispatchEvent(new MouseEvent("click", { clientX: r.left + px, clientY: r.top + 130, bubbles: true }));
    });
    await page.waitForFunction(() => {
      const s = (window as FstWin).__src?.();
      return s && s.lanes && s.lanes.cuts && s.lanes.cuts.length;
    });
    // A point well away from every cut line (mid-gap between two cuts) is not draggable:
    // hovering it keeps the default cursor, so a drag can only start from a real cut handle.
    const probe = await page.evaluate(() => {
      const s = (window as FstWin).__src();
      const cuts = (s.lanes.cuts as number[]).slice().sort((a, b) => a - b);
      // find the widest gap between adjacent cuts and probe its midpoint
      let best = -1, mid = null as number | null;
      for (let i = 1; i < cuts.length; i++) { const g = cuts[i] - cuts[i - 1]; if (g > best) { best = g; mid = (cuts[i] + cuts[i - 1]) / 2; } }
      if (mid == null || best < 1) return null;
      const span = s.w1 - s.w0;
      const x = (t: number) => s.rect.left + ((t - s.w0) / span) * s.rect.width;
      const laneCss = (s.lanes.cssH - s.lanes.rulerCss) / s.lanes.NT;
      const yMid = s.rect.top + s.lanes.rulerCss + laneCss * 0.5;
      return { x: x(mid), y: yMid };
    });
    if (probe) {
      await page.mouse.move(probe.x, probe.y);
      expect(await page.evaluate(() => (document.querySelector("#src") as HTMLElement).style.cursor)).not.toBe("ew-resize");
    }
  });

  test("marquee: dragging across a clip body selects a range; delete splits the clip and shortens the comp", async ({
    page,
    request,
  }) => {
    const before = await getSegments(request);
    const totalBefore = INV.compTotal(before as unknown as ViewSegment[]);
    const keptBefore = (before as Seg[]).filter((s) => s.type === "kept").length;

    // a kept clip with ≥140px visible, selection 60..140px into it (clear of both
    // edge handles), fully inside one clip so the outcome is a clean split
    const tgt = await page.evaluate(() => {
      const st = (window as FstWin).__fst();
      const c = document.querySelector("#fold") as HTMLCanvasElement;
      const r = c.getBoundingClientRect();
      for (const s of st.segs) {
        if (s.type !== "kept") continue;
        const left = Math.max(20, s.x - st.scrollX);
        const right = Math.min(r.width - 20, s.x + s.w - st.scrollX);
        if (right - left < 170) continue;
        // stay ≥15px inside the clip's own edges
        const in0 = Math.max(left, s.x - st.scrollX + 15) + 45;
        const in1 = in0 + 80;
        if (in1 > Math.min(right, s.x + s.w - st.scrollX - 15)) continue;
        return { x0: r.left + in0, x1: r.left + in1, y: r.top + 130 };
      }
      return null;
    });
    expect(tgt, "a kept clip wide enough for an interior marquee").toBeTruthy();

    await page.mouse.move(tgt!.x0, tgt!.y);
    await page.mouse.down();
    await page.mouse.move(tgt!.x1, tgt!.y, { steps: 10 });
    await page.mouse.up();

    const sel = await page.evaluate(() => (window as FstWin).__fst().foldSel);
    expect(sel, "marquee produced a fold selection").toBeTruthy();
    const span = sel!.t1 - sel!.t0;
    expect(span).toBeGreaterThan(0.1);
    await expect(page.locator("#selbar")).toBeVisible();

    const delResp = page.waitForResponse((r) => r.url().includes("/edit/delete-range"));
    await page.locator("#selbar button", { hasText: "delete" }).click();
    expect((await delResp).ok()).toBeTruthy();

    // comp shortened by the span; the clip split one → two; no drift; selection cleared
    await expect
      .poll(async () => INV.compTotal((await getSegments(request)) as unknown as ViewSegment[]), { timeout: SETTLE })
      .toBeLessThan(totalBefore - span + 0.05);
    expect(((await getSegments(request)) as Seg[]).filter((s) => s.type === "kept").length).toBe(keptBefore + 1);
    expect(INV.noTextDrift(await getLintRows(request)).ok, "marquee delete introduced tau-text-drift").toBeTruthy();
    expect(await page.evaluate(() => (window as FstWin).__fst().foldSel)).toBeNull();
  });

  test("marquee: dragging on a source-lane body selects a span; silence flattens just that track", async ({
    page,
    request,
  }) => {
    const undoBefore = (await editState(request)).undo;
    // select a kept clip so the source panel renders lanes, then zoom to 40 px/s
    await page.evaluate(() => {
      const st = (window as FstWin).__fst();
      const c = document.querySelector("#fold") as HTMLCanvasElement;
      const r = c.getBoundingClientRect();
      const s = st.segs.find((x) => x.type === "kept" && x.w > 80)!; // the fixture always has one
      const px = s.x + s.w / 2 - st.scrollX;
      c.dispatchEvent(new MouseEvent("click", { clientX: r.left + px, clientY: r.top + 130, bubbles: true }));
    });
    await page.waitForFunction(() => {
      const s = (window as FstWin).__src?.();
      return s && s.lanes && s.lanes.NT > 0 && s.w1 > s.w0;
    });
    await page.evaluate(() => { const s = (window as FstWin).__src(); (window as FstWin).__srcFocusAt((s.w0 + s.w1) / 2, 40); });
    await page.waitForTimeout(150);

    // an audible 0.8s stretch on lane 0, ≥0.3s clear of every grabbable cut line
    // (at 40 px/s the 7px handle radius is ~0.18s, so the marquee — not a cut drag — arms)
    const tgt = await page.evaluate(async () => {
      const s = (window as FstWin).__src();
      const span = s.w1 - s.w0;
      const x = (t: number) => s.rect.left + ((t - s.w0) / span) * s.rect.width;
      const laneCss = (s.lanes.cssH - s.lanes.rulerCss) / s.lanes.NT;
      const yMid = s.rect.top + s.lanes.rulerCss + laneCss * 0.5;
      const cuts = (s.lanes.laneCuts && s.lanes.laneCuts[0]) || s.lanes.cuts || [];
      const clear = (t: number) => (cuts as number[]).every((c: number) => Math.abs(t - c) > 0.3);
      const taus0 = (s.lanes.taus[0] || []) as [number, number][];
      const amp = async (a: number, b: number) =>
        ((await fetch(`/peaks?s0=${a}&s1=${b}&n=120&track=0`).then((r) => r.json())) as [number, number][])
          .reduce((m, bn) => Math.max(m, Math.abs(bn[0]), Math.abs(bn[1])), 0);
      for (const [lo, hi] of taus0) {
        for (let t0 = Math.max(lo + 0.3, s.w0 + 0.2); t0 + 0.8 <= Math.min(hi - 0.3, s.w1 - 0.2); t0 += 0.4) {
          const t1 = t0 + 0.8;
          if (!clear(t0) || !clear(t1)) continue;
          if ((await amp(t0 + 0.1, t1 - 0.1)) > 0.03) return { x0: x(t0), x1: x(t1), y: yMid, t0, t1, name: s.lanes.names[0] };
        }
      }
      return null;
    });
    expect(tgt, "an audible lane-0 stretch clear of cut lines").not.toBeNull();

    await page.mouse.move(tgt!.x0, tgt!.y);
    await page.mouse.down();
    await page.mouse.move(tgt!.x1, tgt!.y, { steps: 10 });
    await page.mouse.up();

    const sel = await page.evaluate(() => (window as FstWin).__fst().laneSel);
    expect(sel, "marquee produced a lane selection").toBeTruthy();
    expect(sel!.lane).toBe(0);
    await expect(page.locator("#selbar")).toBeVisible();

    const silResp = page.waitForResponse((r) => r.url().includes("/edit/delete-range"));
    await page.locator("#selbar button", { hasText: "silence" }).click();
    expect((await silResp).ok()).toBeTruthy();

    await expect.poll(async () => (await editState(request)).undo, { timeout: SETTLE }).toBeGreaterThan(undoBefore);
    expect(INV.noTextDrift(await getLintRows(request)).ok, "lane silence introduced tau-text-drift").toBeTruthy();
    // the span went flat on track 0 (interior, avoiding boundary-bin bleed)
    await expect
      .poll(async () => srcAmp(page, sel!.s0 + 0.1, sel!.s1 - 0.1), { timeout: SETTLE })
      .toBeLessThan(0.01);
  });

  test("lane silence: the range drawn under the selection is the range the silence applies", async ({
    page,
    request,
  }) => {
    const undoBefore = (await editState(request)).undo;
    await page.evaluate(() => {
      const st = (window as FstWin).__fst();
      const c = document.querySelector("#fold") as HTMLCanvasElement;
      const r = c.getBoundingClientRect();
      const s = st.segs.find((x) => x.type === "kept" && x.w > 80)!;
      const px = s.x + s.w / 2 - st.scrollX;
      c.dispatchEvent(new MouseEvent("click", { clientX: r.left + px, clientY: r.top + 130, bubbles: true }));
    });
    await page.waitForFunction(() => {
      const s = (window as FstWin).__src?.();
      return s && s.lanes && s.lanes.NT > 0 && s.w1 > s.w0;
    });
    await page.evaluate(() => { const s = (window as FstWin).__src(); (window as FstWin).__srcFocusAt((s.w0 + s.w1) / 2, 40); });
    await page.waitForTimeout(150);
    // a 0.83s span on lane 0 inside one clip, clear of the cut lines, with ends off the 0.1 s
    // grid (the silence is laid exactly there)
    const tgt = await page.evaluate(() => {
      const s = (window as FstWin).__src();
      const span = s.w1 - s.w0;
      const x = (t: number) => s.rect.left + ((t - s.w0) / span) * s.rect.width;
      const laneCss = (s.lanes.cssH - s.lanes.rulerCss) / s.lanes.NT;
      const cuts = (s.lanes.laneCuts && s.lanes.laneCuts[0]) || s.lanes.cuts || [];
      const clear = (t: number) => (cuts as number[]).every((c: number) => Math.abs(t - c) > 0.3);
      for (const [lo, hi] of (s.lanes.taus[0] || []) as [number, number][]) {
        for (let t0 = Math.max(lo + 0.3, s.w0 + 0.2) + 0.037; t0 + 0.83 <= Math.min(hi - 0.3, s.w1 - 0.2); t0 += 0.4) {
          if (clear(t0) && clear(t0 + 0.83)) return { x0: x(t0), x1: x(t0 + 0.83), y: s.rect.top + s.lanes.rulerCss + laneCss * 0.5 };
        }
      }
      return null;
    });
    expect(tgt, "a lane-0 stretch clear of cut lines").not.toBeNull();
    await page.mouse.move(tgt!.x0, tgt!.y);
    await page.mouse.down();
    await page.mouse.move(tgt!.x1, tgt!.y, { steps: 10 });
    await page.mouse.up();

    const sel = await page.evaluate(() => (window as FstWin).__fst().laneSel);
    expect(sel, "marquee produced a lane selection").toBeTruthy();
    const pv = await page.evaluate(() => (window as FstWin).__src().lanes.silencePv);
    expect(pv && pv.length, "the lane drew a silence preview").toBeTruthy();
    // the button says the previewed length; the hover says the range
    const btn = page.locator("#selbar button", { hasText: "silence" });
    const total = pv!.reduce((t, x) => t + x.s1 - x.s0, 0);
    await expect(btn).toContainText(total.toFixed(2) + "s");
    expect(await btn.getAttribute("title")).toMatch(/^silences .*what the edit will cut/);

    // the document before and after, read through /doc like the client does
    const ref = (sel as { trackRef?: string }).trackRef!;
    const quiet = async (): Promise<[number, number][]> => {
      const dd = (await (await request.get(`/doc?comp=${COMP}`)).json()) as { doc: DescriptDocument };
      const track = resolveProject(dd.doc).tracks.find((t) => t.mediaRef.id === ref)!;
      const out: [number, number][] = [];
      let pos = 0;
      for (const t of track.scene.timeline.superTau.taus) {
        const a = t.audioSegment;
        const d = (a?.duration ?? 0) / (a?.speed || 1);
        if (!a?.mediaRefId && d > 0) {
          const last = out[out.length - 1];
          if (last && Math.abs(last[1] - pos) < 1e-9) last[1] = pos + d;
          else out.push([pos, pos + d]);
        }
        pos += d;
      }
      return out;
    };
    const before = await quiet();
    const silResp = page.waitForResponse((r) => r.url().includes("/edit/delete-range"));
    await btn.click();
    expect((await silResp).ok()).toBeTruthy();
    await expect.poll(async () => (await editState(request)).undo, { timeout: SETTLE }).toBeGreaterThan(undoBefore);
    const after = await quiet();
    const added = after.filter(([a, b]) => !before.some(([x, y]) => Math.abs(x - a) < 1e-9 && Math.abs(y - b) < 1e-9));
    expect(added.length).toBe(pv!.length);
    added.forEach(([a, b], k) => {
      expect(Math.abs(a - pv![k].s0), "previewed start = applied start").toBeLessThan(1e-6);
      expect(Math.abs(b - pv![k].s1), "previewed end = applied end").toBeLessThan(1e-6);
    });
  });

  // ── PREVIEW_MIX: pre-commit A/B audition (client Web Audio preview mixer) ──
  // The A/B button plays the mix through the browser mixer by fetching ONE /audition per
  // lane (&track=i) and decoding it — it must persist NOTHING (no /edit/* POST). And the
  // redact commit surfaces the honest "previewed as a dip, committed as a spacer" hint.
  test("A/B preview: redact rows get a ▶ A/B button that auditions per-lane and writes nothing; commit shows the recheck hint", async ({
    page,
    request,
  }) => {
    // S5: the A/B affordance renders on a mute row.
    const row = page.locator("#probbody tr.redact").first();
    const ab = row.getByRole("button", { name: /A\/B/ });
    await expect(ab, "redact row carries a ▶ A/B preview button").toBeVisible();

    // Clicking A/B issues a per-lane /audition?...&track= fetch and NO /edit/* POST.
    let sawEdit = false;
    const onReq = (r: { url: () => string }) => {
      if (r.url().includes("/edit/")) sawEdit = true;
    };
    page.on("request", onReq);
    // The snapshot depth is MONOTONIC across the file (see stackDepths' note above) — every
    // earlier test's writes are still counted here — so the question "did the preview write
    // anything" is a DELTA, not `=== 0`. As an absolute it only passed when this test ran first.
    const depthBefore = (await editState(request)).undo;
    const auditionResp = page.waitForResponse((r) => /\/audition\?.*track=/.test(r.url()));
    await ab.click();
    const resp = await auditionResp;
    expect(resp.ok(), "the A/B fetch is a per-lane /audition").toBeTruthy();
    expect(new URL(resp.url()).searchParams.get("track"), "carries &track=").not.toBeNull();
    await page.waitForTimeout(300); // give any stray POST a beat to fire
    page.off("request", onReq);
    expect(sawEdit, "preview must persist nothing — no /edit/* POST").toBe(false);
    expect((await editState(request)).undo, "preview leaves the undo stack untouched").toBe(depthBefore);

    // S6: committing the redact surfaces the level-dip→spacer recheck hint on the status line.
    const redactResp = page.waitForResponse((r) => r.url().includes("/edit/redact"));
    await row.getByRole("button", { name: /^Redact / }).click();
    expect((await redactResp).ok()).toBeTruthy();
    // BEFORE the lint poll, not after: showHint self-clears a non-error hint after 3.5s, and the
    // relint routinely outlasts that — so asserting the hint downstream of the poll was racing a
    // timer, and lost whenever the redact confirmed fast (the optimistic path) and lint was slow.
    await expect(page.locator("#hint"), "redact commit shows the recheck hint").toContainText("recheck the seam", {
      timeout: SETTLE,
    });
    await expect.poll(async () => redactOthers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(0);
  });

  // ── fold-lane discoverability closures (the conceded manual-smoke gap) ────────
  // Cheap parity checks that mirror the source-lane cursor pattern for the top (#fold) lane.
  // Hover only — no edit committed, so nothing to drain.
  test("fold hover: the cursor flips to ew-resize on a clip edge (discoverable trim handle)", async ({ page }) => {
    const target = await page.evaluate(() => {
      const st = (window as unknown as { __fst(): { scrollX: number; segs: { type: string; x: number; w: number }[] } }).__fst();
      const c = document.querySelector("#fold") as HTMLCanvasElement;
      const r = c.getBoundingClientRect();
      for (const s of st.segs) {
        if (s.type !== "kept") continue;
        const screenRight = s.x + s.w - st.scrollX;
        if (screenRight > 100 && screenRight < r.width - 30 && s.w > 120) {
          return { x: r.left + screenRight, y: r.top + 130 };
        }
      }
      return null;
    });
    expect(target, "a kept clip with a visible right edge").toBeTruthy();
    await page.mouse.move(target!.x, target!.y);
    await expect
      .poll(() => page.evaluate(() => (document.querySelector("#fold") as HTMLElement).style.cursor))
      .toBe("ew-resize");
  });

  // A ctrl+wheel over #fold zooms the fold lane (px/s rises), and the comp total (the layout's
  // time extent) is invariant under zoom — a sane layout. The #fold wheel handler zooms only
  // with a modifier (shift/ctrl/meta) — a plain wheel pans — and page.mouse.wheel can't carry
  // modifiers, so dispatch the WheelEvent the handler's own logic reads (fold.ts wheel handler).
  test("fold strips: a click on a finding's flag leaves it armed, and one on the overview moves the view, not the playhead", async ({ page }) => {
    const fold = (await page.locator("#fold").boundingBox())!;
    const flag = await page.waitForFunction((width) => {
      const w = window as FstWin, st = w.__fst();
      for (const m of w.__state().problems.markers) {
        const s = st.segs.find((s) => s.type === "kept" && m.t >= s.outStart! && m.t < s.outEnd!), x = s ? s.x + (m.t - s.outStart!) * st.pxps - st.scrollX : -1;
        if (x > 20 && x < width - 20) return { x };
      }
      return null;
    }, fold.width).then((h) => h.jsonValue());
    await page.mouse.click(fold.x + flag!.x, fold.y + 25);
    await page.waitForTimeout(50);
    expect((await page.evaluate(() => (window as FstWin).__fst().aud)).source).toBe("lint");

    const before = await page.evaluate(() => (window as FstWin).__fst());
    await page.mouse.click(fold.x + fold.width * 0.7, fold.y + 6);
    await page.waitForTimeout(50);
    const after = await page.evaluate(() => (window as FstWin).__fst());
    expect(after.scrollX).not.toBeCloseTo(before.scrollX, 0);
    expect(after.headC).toBe(before.headC);
    expect(after.aud.range).toEqual(before.aud.range);
  });

  test("fold wheel-zoom: ctrl+wheel changes px/s and keeps the comp total invariant", async ({ page }) => {
    const before = await page.evaluate(() => {
      const f = (window as unknown as { __fst(): { pxps: number; total: number } }).__fst();
      return { pxps: f.pxps, total: f.total };
    });
    await page.evaluate(() => {
      const c = document.querySelector("#fold") as HTMLElement;
      const r = c.getBoundingClientRect();
      c.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: -240, // negative = zoom in (np = pxps * exp(-deltaY*0.0015))
          ctrlKey: true,
          clientX: r.left + r.width / 2,
          clientY: r.top + 130,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const after = await page.evaluate(() => {
      const f = (window as unknown as { __fst(): { pxps: number; total: number } }).__fst();
      return { pxps: f.pxps, total: f.total };
    });
    expect(after.pxps, "ctrl+wheel up zooms in — px/s rises").toBeGreaterThan(before.pxps);
    expect(Math.abs(after.total - before.total), "zoom must not change the comp total").toBeLessThan(0.001);
  });

  // ── audition range (docs/audition-design.md Part 1) ─────────────────────────────────
  // Typed window: `FstWin` at the top of the file (one alias for every hook).

  test("audition (slice 1): lint click arms the finding's span as THE band; Space plays it edge-to-edge and STOPS; Space replays; Esc disarms back to the plain transport", async ({ page }) => {
    // a lint-row click arms the audition band to the finding's comp span, exactly (first td —
    // the row body, not one of its action buttons). The band IS the whole play region.
    // Needs an EXACT arm: a finding over SHORT_FINDING (1s) that isn't a silence — shorter ones
    // and silence gaps arm widened + looping (client/widgets/fold.ts jumpToProblem) — and short
    // enough to play quickly.
    await (await row(page, EXACT_ARM)).locator("td").first().click();
    const armed0 = await page.evaluate(() => (window as FstWin).__fst());
    const armed = armed0.aud;
    expect(armed.range, "lint click arms the audition band").toBeTruthy();
    expect(armed.source, "a lint arm carries its provenance").toBe("lint");
    expect(armed.hasFinding, "…and the finding row rides along").toBe(true);
    expect(armed.core, "an exact (unwidened) arm has no core marker — band IS the span").toBeNull();
    const c0: number = armed.range![0], c1: number = armed.range![1];
    expect(Math.abs(armed0.headC - c0), "the head parks AT the band start — inside the band").toBeLessThan(0.01);

    // Space → plays the band: the stop bound is the band END, nothing outside it
    await page.keyboard.press("Space");
    await page.waitForFunction(() => { const s = (window as FstWin).__fst(); return s.playing || s.aud.stoppedAtEnd; }, undefined, { timeout: 20_000 });
    // ... and it STOPS there: playing flips off, the head left AT the band end (no rewind, still inside)
    await page.waitForFunction(() => { const s = (window as FstWin).__fst(); return !s.playing && s.aud.stoppedAtEnd; }, undefined, { timeout: 60_000 });
    const stopped = await page.evaluate(() => (window as FstWin).__fst());
    expect(Math.abs(stopped.headC - c1), "stopped AT the band end").toBeLessThan(0.05);
    expect(stopped.aud.range, "the band stays armed at the stop").toBeTruthy();
    expect(stopped.aud.range![0]).toBeCloseTo(c0, 2);
    expect(stopped.aud.range![1]).toBeCloseTo(c1, 2);

    // Space at the end → REPLAYS the same band from its start (no escalation, no widening).
    // The head jumps back from c1 to c0 and plays on; on a ~1s band a poll can't reliably catch
    // it AT c0, so check it went back into the band's first half (the replay, not a resume at c1).
    await page.keyboard.press("Space");
    await page.waitForFunction(([a, b]) => { const h = (window as FstWin).__fst().headC; return h >= a - 0.05 && h < (a + b) / 2; }, [c0, c1], { timeout: 20_000 });
    const replay = await page.evaluate(() => (window as FstWin).__fst().aud);
    expect(replay.range![1], "replay keeps the same band").toBeCloseTo(c1, 2);
    expect(replay.stopAtC == null || Math.abs(replay.stopAtC - c1) < 0.01, "replay bounds at the same band end").toBeTruthy();
    // let the short replay run to its bounded stop before moving on
    await page.waitForFunction(() => { const s = (window as FstWin).__fst(); return !s.playing && s.aud.stoppedAtEnd; }, undefined, { timeout: 60_000 });
    // Esc disarms → Space behaves exactly as before (unbounded)
    await page.keyboard.press("Escape");
    const off = await page.evaluate(() => (window as FstWin).__fst().aud);
    expect(off.range).toBeNull();
    expect(off.stopAtC).toBeNull();
    expect(off.source, "disarm clears the provenance").toBeNull();
    await page.keyboard.press("Space");
    await page.waitForFunction(() => (window as FstWin).__fst().playing === true, undefined, { timeout: 20_000 });
    expect(await page.evaluate(() => (window as FstWin).__fst().aud.stopAtC), "disarmed Space is unbounded").toBeNull();
    await page.keyboard.press("Space"); // leave the transport paused

    // a plain click on the timeline BODY (outside the gutter) disarms too
    await page.locator("#probbody tr.jump").first().locator("td").first().click();
    expect(await page.evaluate(() => (window as FstWin).__fst().aud.range)).not.toBeNull();
    const body = await page.evaluate(() => { const st = (window as FstWin).__fst();
      const c = document.querySelector("#fold") as HTMLCanvasElement; const r = c.getBoundingClientRect();
      // the middle of a kept clip's ON-SCREEN part: at the armed zoom a clip is often wider than
      // the canvas, so its own midpoint is off-screen while its body fills the view
      for (const s of st.segs) { if (s.type !== "kept") continue;
        const lo = Math.max(60, s.x - st.scrollX), hi = Math.min(r.width - 60, s.x + s.w - st.scrollX);
        if (hi - lo >= 120) return { x: r.left + (lo + hi) / 2, y: r.top + 130 }; }
      return null; });
    expect(body, "a kept clip body is on-screen").toBeTruthy();
    await page.mouse.click(body!.x, body!.y);
    expect(await page.evaluate(() => (window as FstWin).__fst().aud.range), "timeline body click disarms").toBeNull();
  });

  test("keys tab: sidebar defaults OPEN on keys; availability lights with state; rail tabs switch to layers", async ({ page }) => {
    // default: the tabbed sidebar starts open ON the keys tab (rail chrome)
    await expect(page.locator("#sidebar")).toHaveClass(/open/);
    await expect(page.locator("#railKeys")).toHaveClass(/on/);
    await expect(page.locator("#keylist")).toBeVisible();
    await expect(page.locator("#layerlist")).toBeHidden();
    // context-gated rows start dimmed (nothing armed on a fresh page)
    const iRow = page.locator("#keylist .krow").filter({ hasText: "ignore armed finding" });
    const spaceRow = page.locator("#keylist .krow").filter({ hasText: "play / pause" });
    await expect(iRow).toHaveClass(/koff/);
    await expect(spaceRow, "always-on rows are never dimmed").not.toHaveClass(/koff/);
    // arm a finding → the triage keys light up (the panel refreshes on its own interval)
    // (one with a span: a row without can't be ignored, and the key stays dim on it)
    await (await row(page, { rule: "tau-filler", state: "open" })).locator("td").first().click();
    await expect(iRow).not.toHaveClass(/koff/, { timeout: 5_000 });
    // Esc disarms → back to dim
    await page.keyboard.press("Escape");
    await expect(iRow).toHaveClass(/koff/, { timeout: 5_000 });
    // rail: switch to the layers tab, then toggle the same tab to close the panel
    await page.locator("#railLayers").click();
    await expect(page.locator("#layerlist")).toBeVisible();
    await expect(page.locator("#keylist")).toBeHidden();
    await page.locator("#railLayers").click();
    await expect(page.locator("#sidebar")).not.toHaveClass(/open/);
    // reopen keys for the next tests' default expectation is per-page, so no restore needed
  });

  test("audition triage: `i` ignores the armed finding and advances to the next", async ({ page, request }) => {
    // arm a finding `i` can ignore — the band carries the row (the `i` gate). Picked by what it
    // is, not by position: the table's first rows are seq-solo-word-dropped, which carry no
    // source span, and ignoring needs one (doIgnore refuses, so no /ignore is ever posted).
    await (await row(page, { rule: "tau-filler", state: "open" })).locator("td").first().click();
    const a0 = await page.evaluate(() => (window as FstWin).__fst().aud);
    expect(a0.finding, "a lint arm carries the finding identity").toBeTruthy();

    // i → POST /ignore for exactly that finding, then advance: the NEXT finding arms
    const ignoreResp = page.waitForResponse((r) => r.url().endsWith("/ignore") && r.request().method() === "POST");
    await page.keyboard.press("i");
    expect((await ignoreResp).ok()).toBeTruthy();
    await page.waitForFunction((r0) => { const s = (window as FstWin).__fst();
      return !!(s.aud.range && Math.abs(s.aud.range[0] - r0) > 0.01 && s.aud.source === "lint" && s.aud.hasFinding);
    }, a0.range![0], { timeout: 20_000 });

    // with no lint-armed finding (Esc → gutter-land), `i` must be inert — no stale ignore
    await page.keyboard.press("Escape");
    const quiet = page.waitForResponse((r) => r.url().endsWith("/ignore"), { timeout: 1500 }).catch(() => null);
    await page.keyboard.press("i");
    expect(await quiet, "i without an armed finding fires nothing").toBeNull();

    // cleanup: unignore through the API with the finding's own key, so the fixture's row
    // set is unchanged for the rest of the suite (ignores persist server-side)
    const f = a0.finding!;
    const un = await request.post("/unignore", { data: { rule: f.rule, speaker: f.speaker, s0: f.srcStart, s1: f.srcEnd, text: f.text } });
    expect(un.ok()).toBeTruthy();
  });

  test("filler triage: `f` removes the ARMED filler — comp shortens, row clears", async ({ page, request }) => {
    expect(freeFillers(await getLintRows(request)).length, "fixture has 3 free fillers").toBe(3);
    // arm a FREE filler row (has a Remove button without the near suffix) by clicking it
    const tr = page.locator("#probbody tr")
      .filter({ has: page.getByRole("button", { name: /^Remove / }) })
      .filter({ hasNot: page.getByText("(near)") })
      .first();
    await tr.locator("td").first().click();
    await page.waitForFunction(() => (window as FstWin).__fst().aud.hasFinding, undefined, { timeout: 10_000 });
    const totalBefore = (await page.evaluate(() => (window as FstWin).__fst())).total;

    const cutResp = page.waitForResponse((r) => r.url().includes("/edit/cut"));
    await page.keyboard.press("f");
    expect((await cutResp).ok()).toBeTruthy();
    await expect.poll(async () => freeFillers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(2);
    expect((await page.evaluate(() => (window as FstWin).__fst())).total, "the comp shortened by the filler").toBeLessThan(totalBefore - 0.01);
  });

  test("filler triage: `m` (and the Silence button) silences the ARMED filler IN PLACE — row clears, comp total unchanged", async ({ page, request }) => {
    expect(freeFillers(await getLintRows(request)).length, "fixture has 3 free fillers").toBe(3);
    const tr = page.locator("#probbody tr")
      .filter({ has: page.getByRole("button", { name: /^Remove / }) })
      .filter({ hasNot: page.getByText("(near)") })
      .first();
    // the row carries BOTH actions: Remove (cut) and the new length-preserving Silence
    await expect(tr.getByRole("button", { name: /^Silence / })).toHaveCount(1);
    await tr.locator("td").first().click();
    await page.waitForFunction(() => (window as FstWin).__fst().aud.hasFinding, undefined, { timeout: 10_000 });
    const totalBefore = (await page.evaluate(() => (window as FstWin).__fst())).total;

    // the armed finding's own span: a short finding arms WIDENED, with the exact span as the core
    const wordBand = (await page.evaluate(() => { const a = (window as FstWin).__fst().aud; return a.core ?? a.range; }))!;
    const redactResp = page.waitForResponse((r) => r.url().includes("/edit/redact"));
    await page.keyboard.press("m");
    expect((await redactResp).ok()).toBeTruthy();
    // post-Silence confirmation listen: the band re-arms WIDENED around the kept-in-place
    // word (edges ± roll), with the exact word span as the bright core — like Remove's
    // splice re-arm, but the word's comp span is stable (length-preserving edit)
    await page.waitForFunction((w0) => { const s = (window as FstWin).__fst();
      return !!(s.aud.range && s.aud.range[0] < w0 - 1 && s.aud.source === "splice"); }, wordBand[0], { timeout: 10_000 });
    const rearmed = await page.evaluate(() => (window as FstWin).__fst());
    expect(rearmed.aud.core, "the exact word span rides as the core").toBeTruthy();
    expect(rearmed.aud.core![0], "core = the word's stable comp span").toBeCloseTo(wordBand[0], 1);
    expect(rearmed.aud.range![1], "band widened past the word's end").toBeGreaterThan(wordBand[1] + 1);
    // the redacted span stops mapping through srcSpanToSeq, so the finding clears on re-lint…
    await expect.poll(async () => freeFillers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(2);
    // …but the comp NEVER shortens: the word is silenced on the speaker's track, the space stays
    expect((await page.evaluate(() => (window as FstWin).__fst())).total, "a silence is length-preserving").toBeCloseTo(totalBefore, 3);
  });

  test("triage continuity: F8 right after Remove continues from the removed finding's time-slot, never the list top", async ({ page, request }) => {
    // The bug this pins: Remove marks the row pendingCleared; any re-render in the ~1.5s
    // before relint lands filters that row out of PROBNAV — and the cursor used to
    // evaporate with it (no tombstone: the row was still in stale LINT and not ignored).
    // The next F8 then restarted the walk at the TOP of the list and armed a far-away
    // finding — "the preview goes to some other one". Now the pendingCleared row
    // tombstones like any just-acted-on finding, and a lost cursor recovers by time.

    // pick a Remove-able row strictly INTERIOR to the list (not first, not last) so
    // "continued near the slot" is distinguishable from "restarted at the top"
    const pick = await page.evaluate(() => {
      const trs = Array.from(document.querySelectorAll("#probbody tr.jump"));
      const ok = (tr: Element) => Array.from(tr.querySelectorAll("button"))
        .some((b) => /^Remove /.test(b.textContent || "") && !/\(near\)/.test(b.textContent || ""));
      for (let i = trs.length - 2; i > 0; i--) if (ok(trs[i])) return i;
      return -1;
    });
    expect(pick, "an interior Remove-able row exists").toBeGreaterThan(0);

    // click the row body → cursor lands on it + its span arms
    const row = page.locator("#probbody tr.jump").nth(pick);
    await row.locator("td").first().click();
    const armed = await page.evaluate(() => (window as FstWin).__fst().aud);
    expect(armed.source).toBe("lint");
    const slot: number = armed.range![0];
    // fixture guard: the list top must be far from the slot, or the assertion can't discriminate
    const rows0 = await getLintRows(request);
    const firstT = Math.min(...rows0.map((r) => r.compTime ?? Infinity));
    expect(slot - firstT, "picked row is well after the list top").toBeGreaterThan(3);

    // hold the pendingCleared window OPEN: delay the client's post-edit /lint refetch so the
    // fixture's fast relint (~1s) can't close the race before the chip re-renders + F8 land.
    // (In production the window is the real ~1.5s relint; here we pin it at 4s.)
    await page.route("**/lint*", async (r) => { await new Promise((res) => setTimeout(res, 4000)); await r.continue(); });

    // Remove (the button stops propagation — the cursor stays on this row) → splice re-arm
    const cutResp = page.waitForResponse((r) => r.url().includes("/edit/cut"));
    await row.getByRole("button", { name: /^Remove / }).filter({ hasNotText: "(near)" }).click();
    expect((await cutResp).ok()).toBeTruthy();
    await page.waitForFunction(() => (window as FstWin).__fst().aud.source === "splice", undefined, { timeout: 20_000 });

    // force re-renders INSIDE the pendingCleared window (solo one type chip, then back to
    // all — each is a full renderProbs). This is exactly where the cursor used to vanish.
    await page.locator("#typefilter .redactchip").click();
    await page.locator("#typefilter .redactchip").click();

    // F8 → the walk continues from the removed finding's time-slot (nearest open finding at
    // or after it — post-cut times shift left a little, hence the slack), NOT the list top
    await page.keyboard.press("F8");
    await page.waitForFunction(() => { const s = (window as FstWin).__fst();
      return s.aud.source === "lint" && s.aud.hasFinding; }, undefined, { timeout: 20_000 });
    const next = await page.evaluate(() => (window as FstWin).__fst().aud);
    expect(next.range![0], "F8 continued near the removed finding's slot").toBeGreaterThan(slot - 2);
    await page.unroute("**/lint*");
  });

  test("audition (slice 2): Remove re-arms on the splice; the first Space is the confirmation listen (splice ± roll, stops); undo still restores", async ({ page, request }) => {
    expect(freeFillers(await getLintRows(request)).length, "fixture has 3 free fillers").toBe(3);

    const cutResp = page.waitForResponse((r) => r.url().includes("/edit/cut"));
    await page.getByRole("button", { name: /^Remove / }).filter({ hasNotText: "(near)" }).first().click();
    expect((await cutResp).ok()).toBeTruthy();

    // the post-edit re-arm lands ON the splice: a POINT, so the band arms splice ± 1.5s
    // (widenPoint — the confirmation-listen window), computed from the post-apply re-derive
    // (never pre-edit comp numbers)
    await page.waitForFunction(() => { const s = (window as FstWin).__fst();
      return !!(s.aud.range && Math.abs((s.aud.range[1] - s.aud.range[0]) - 3) < 0.1); }, undefined, { timeout: 20_000 });
    const band0 = (await page.evaluate(() => (window as FstWin).__fst().aud.range))!;
    const seam: number = (band0[0] + band0[1]) / 2;   // the splice sits at the band's midpoint
    expect(Math.abs((await page.evaluate(() => (window as FstWin).__fst().headC)) - band0[0]),
      "head parked AT the band start (inside the band)").toBeLessThan(0.01);
    expect(await page.evaluate(() => (window as FstWin).__fst().aud.source),
      "the post-Remove re-arm declares splice provenance").toBe("splice");
    // a widened arm keeps the producer's exact span as the visual CORE (the fold paints it
    // bright inside the band — same mechanism that keeps a <50ms low-conf filler visible)
    const core0 = (await page.evaluate(() => (window as FstWin).__fst().aud.core))!;
    expect(core0, "widenPoint arms carry the exact span as the core").toBeTruthy();
    expect(core0[1] - core0[0], "the splice core is a point").toBeLessThan(0.05);
    expect(Math.abs((core0[0] + core0[1]) / 2 - seam), "core sits at the splice (band midpoint)").toBeLessThan(0.05);

    // first Space after Remove = the confirmation listen: the band edge-to-edge, then STOP
    await page.keyboard.press("Space");
    await page.waitForFunction(() => (window as FstWin).__fst().playing === true, undefined, { timeout: 20_000 });
    const st = await page.evaluate(() => (window as FstWin).__fst());
    expect(Math.abs(st.aud.stopAtC! - band0[1]), "bound = the band end, nothing outside it").toBeLessThan(0.01);
    await page.waitForFunction(() => { const s = (window as FstWin).__fst(); return !s.playing && s.aud.stoppedAtEnd; }, undefined, { timeout: 60_000 });

    // the edit itself landed, and undo still restores it
    await expect.poll(async () => freeFillers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(2);
    await page.locator("#undoBtn").click();
    await expect.poll(async () => freeFillers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(3);

    // ⌘Z symmetry (producer 3): the undo re-arms the RESTORED region — a real-width span
    // (armed exactly; no widening for real spans) starting at the seam — so the next Space
    // hears the material back in place.
    await page.waitForFunction((sm) => { const s = (window as FstWin).__fst();
      return !!(s.aud.range && (s.aud.range[1] - s.aud.range[0]) > 0.05
        && Math.abs(s.aud.range[0] - sm) < 0.05); }, seam, { timeout: 30_000 });
    const back = (await page.evaluate(() => (window as FstWin).__fst().aud.range))!;
    expect(await page.evaluate(() => (window as FstWin).__fst().aud.source),
      "the undo re-arm declares zundo provenance").toBe("zundo");
    expect(Math.abs((await page.evaluate(() => (window as FstWin).__fst().headC)) - back[0]),
      "head parked at the restored band's start").toBeLessThan(0.01);
    await page.keyboard.press("Space");
    await page.waitForFunction(() => { const s = (window as FstWin).__fst(); return s.playing || s.aud.stoppedAtEnd; }, undefined, { timeout: 20_000 });
    await page.waitForFunction(() => { const s = (window as FstWin).__fst(); return !s.playing && s.aud.stoppedAtEnd; }, undefined, { timeout: 60_000 });
    expect(Math.abs((await page.evaluate(() => (window as FstWin).__fst().headC)) - back[1]),
      "confirmation listen stops at the restored band's end").toBeLessThan(0.05);

    // "redo likewise": redo re-removes the filler and re-arms the SPLICE — a point, widened
    // to splice ± 1.5s with the seam at its midpoint
    await page.locator("#redoBtn").click();
    await expect.poll(async () => freeFillers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(2);
    await page.waitForFunction((sm) => { const s = (window as FstWin).__fst();
      return !!(s.aud.range && Math.abs((s.aud.range[1] - s.aud.range[0]) - 3) < 0.1
        && Math.abs((s.aud.range[0] + s.aud.range[1]) / 2 - sm) < 0.05); }, seam, { timeout: 30_000 });
  });

  // ── client reality playback (Gate 3: end-to-end behavior) ─────────────────────

  test("reality playback: Space inside the optimistic-confirm gap plays LOCAL truth immediately — no /audio, no defer", { tag: "@timing" }, async ({ page }) => {
    // THE INVERSE of the old stale-audio race. The comp transport now derives its play
    // schedule from the locally-applied doc and mixes /audition pages client-side, so a
    // play inside the confirm gap needs no server render and no awaitServerTruth defer:
    // it starts BEFORE the /edit/cut response lands and never touches /audio. The defer
    // still guards the routed /audio fallback — pinned by the routing test below.
    let cutRespAt = 0;
    const audioReqs: number[] = [];
    await page.route("**/edit/cut", async (r) => {
      await new Promise((res) => setTimeout(res, 1500));
      cutRespAt = Date.now();
      await r.continue();
    });
    page.on("request", (r) => { if (r.url().includes("/audio?comp=")) audioReqs.push(Date.now()); });

    const totalBefore = await page.evaluate(() => (window as FstWin).__fst().total);
    await page.getByRole("button", { name: /^Remove / }).filter({ hasNotText: "(near)" }).first().click();
    // the local apply lands immediately (content gone), while the POST is still held open
    await page.waitForFunction((tb) => (window as FstWin).__fst().total < tb - 0.01, totalBefore, { timeout: 10_000 });
    expect(cutRespAt, "local apply rendered before the server responded").toBe(0);

    // Space NOW — inside the gap. The Remove armed the splice band; playback must start
    // from local truth without waiting for the server.
    await page.keyboard.press("Space");
    await page.waitForFunction(() => (window as FstWin).__fst().playing === true, undefined, { timeout: 10_000 });
    const live = await page.evaluate(() => (window as FstWin).__fst());
    expect(cutRespAt, "playback started BEFORE the confirm landed — the defer no longer applies here").toBe(0);
    expect(live.reality.active, "the client schedule is the live comp voice").toBe(true);
    expect(live.reality.lastPath).toBe("client");

    // …and the played duration matches the POST-cut band: bounded stop at the band end.
    await page.waitForFunction(() => { const s = (window as FstWin).__fst(); return !s.playing && s.aud.stoppedAtEnd; }, undefined, { timeout: 60_000 });
    const stopped = await page.evaluate(() => (window as FstWin).__fst());
    expect(Math.abs(stopped.headC - stopped.aud.range![1]), "stopped AT the post-cut band end").toBeLessThan(0.05);
    expect(audioReqs.length, "zero /audio?comp= fetches — the client path took the whole play").toBe(0);
    await page.unroute("**/edit/cut");
  });

  test("reality playback: a band play makes ZERO /audio requests and the head progresses at schedule rate", { tag: "@timing" }, async ({ page }) => {
    const audioReqs: string[] = [];
    page.on("request", (r) => { if (r.url().includes("/audio?comp=")) audioReqs.push(r.url()); });
    // an exact, non-looping arm that plays to its end quickly (see EXACT_ARM)
    await (await row(page, EXACT_ARM)).locator("td").first().click();
    const armed = await page.evaluate(() => (window as FstWin).__fst());
    const c0 = armed.aud.range![0], c1 = armed.aud.range![1];
    const t0 = Date.now();
    await page.keyboard.press("Space");
    await page.waitForFunction(() => (window as FstWin).__fst().playing === true, undefined, { timeout: 10_000 });
    expect((await page.evaluate(() => (window as FstWin).__fst())).reality.active, "client path took the window").toBe(true);
    await page.waitForFunction(() => { const s = (window as FstWin).__fst(); return !s.playing && s.aud.stoppedAtEnd; }, undefined, { timeout: 60_000 });
    const elapsed = (Date.now() - t0) / 1000;
    const stopped = await page.evaluate(() => (window as FstWin).__fst());
    expect(Math.abs(stopped.headC - c1), "head left AT the band end").toBeLessThan(0.05);
    // head progression matches the schedule: the bounded play of [c0,c1] takes ~its length
    // of wall clock (start latency + rAF granularity inside the tolerance)
    expect(Math.abs(elapsed - (c1 - c0)), "played duration tracks the band length").toBeLessThan(1.0);
    expect(audioReqs, "zero /audio?comp= fetches during a client-path play").toEqual([]);
  });

  test("reality rate (C-rate-A): rate≠1 plays a LOCAL element render — zero /audio, instant even inside the confirm gap", { tag: "@timing" }, async ({ page }) => {
    // The inverse of the pre-C4 routing test (assertion FLIPPED, not weakened): rate≠1
    // still rides the element (native pitch-preserving time-stretch), but the element
    // window is a LOCAL render of the freshly-applied doc over immutable raw pages — no
    // /audio fetch, no awaitServerTruth defer. A post-Remove play at 1.5× inside a
    // pinned-open confirm gap starts BEFORE the server confirm.
    let cutRespAt = 0;
    const audioReqs: number[] = [];
    await page.route("**/edit/cut", async (r) => {
      await new Promise((res) => setTimeout(res, 1500));
      cutRespAt = Date.now();
      await r.continue();
    });
    page.on("request", (r) => { if (r.url().includes("/audio?comp=")) audioReqs.push(Date.now()); });

    await page.locator("#speed").selectOption("1.5");
    const totalBefore = await page.evaluate(() => (window as FstWin).__fst().total);
    await page.getByRole("button", { name: /^Remove / }).filter({ hasNotText: "(near)" }).first().click();
    await page.waitForFunction((tb) => (window as FstWin).__fst().total < tb - 0.01, totalBefore, { timeout: 10_000 });
    expect(cutRespAt, "local apply rendered before the server responded").toBe(0);

    await page.keyboard.press("Space");
    await page.waitForFunction(() => (window as FstWin).__fst().playing === true, undefined, { timeout: 30_000 });
    const live = await page.evaluate(() => (window as FstWin).__fst());
    expect(live.reality.active, "rate≠1 rides the element, not a Web Audio schedule").toBe(false);
    expect(live.reality.lastPath).toBe("element");
    expect(cutRespAt, "playback started BEFORE the confirm landed — no defer on the local render").toBe(0);
    expect(audioReqs.length, "zero /audio requests — the element played a local render").toBe(0);
    await page.keyboard.press("Space"); // pause before handing back
    await expect.poll(() => cutRespAt, { timeout: 10_000 }).toBeGreaterThan(0); // let the held confirm land before the afterEach undo
    await page.unroute("**/edit/cut");
  });

  test("reality rate (C-rate-A): band plays at 1.5× and 2× make ZERO /audio requests and take ≈ band/rate", { tag: "@timing" }, async ({ page }) => {
    const audioReqs: string[] = [];
    page.on("request", (r) => { if (r.url().includes("/audio?comp=")) audioReqs.push(r.url()); });
    for (const rate of [1.5, 2]) {
      await page.locator("#speed").selectOption(String(rate));
      await (await row(page, EXACT_ARM)).locator("td").first().click();
      const armed = await page.evaluate(() => (window as FstWin).__fst());
      const c0 = armed.aud.range![0], c1 = armed.aud.range![1];
      const t0 = Date.now();
      await page.keyboard.press("Space");
      await page.waitForFunction(() => (window as FstWin).__fst().playing === true, undefined, { timeout: 30_000 });
      await page.waitForFunction(() => { const s = (window as FstWin).__fst(); return !s.playing && s.aud.stoppedAtEnd; }, undefined, { timeout: 60_000 });
      const elapsed = (Date.now() - t0) / 1000;
      const stopped = await page.evaluate(() => (window as FstWin).__fst());
      expect(Math.abs(stopped.headC - c1), `head left AT the band end (${rate}×)`).toBeLessThan(0.05);
      expect(Math.abs(elapsed - (c1 - c0) / rate), `played duration ≈ band/rate (pitch-preserving stretch, ${rate}×)`).toBeLessThan(1.0);
      expect(audioReqs, `zero /audio?comp= fetches at ${rate}×`).toEqual([]);
    }
  });

  test("reality latency: warm-cache play start < 50ms; cold start no worse than the /audio path", { tag: "@timing" }, async ({ page }) => {
    // keypress→PB.playing, measured in-page (rAF-granular poll). Correct-but-slow fails.
    const measure = (): Promise<number> => page.evaluate(() => new Promise<number>((res) => {
      const t0 = performance.now();
      (document.querySelector("#play") as HTMLButtonElement).click();
      const poll = (): void => { if ((window as FstWin).__fst().playing) res(performance.now() - t0); else requestAnimationFrame(poll); };
      requestAnimationFrame(poll);
    }));
    const pause = async (): Promise<void> => {
      await page.evaluate(() => (document.querySelector("#play") as HTMLButtonElement).click());
      await page.waitForFunction(() => !(window as FstWin).__fst().playing, undefined, { timeout: 10_000 });
    };
    const coldClient = await measure(); // fresh page: pages fetch + decode
    await pause();
    const warm = await measure(); // same window — every page cached
    await pause();
    expect((await page.evaluate(() => (window as FstWin).__fst())).reality.lastPath, "both starts took the client path").toBe("client");
    expect(warm, "warm-cache start beats the 50ms budget").toBeLessThan(50);

    // cold budget: no worse than the element path on the SAME window (fresh page,
    // rate≠1 forces it — since C4 a LOCAL render; generous slack absorbs machine noise)
    await page.goto("/");
    await waitReady(page);
    await page.locator("#speed").selectOption("1.5");
    const elementCold = await measure();
    await pause();
    expect(coldClient, `cold client start (${coldClient.toFixed(0)}ms) vs element path (${elementCold.toFixed(0)}ms)`)
      .toBeLessThan(elementCold * 1.5 + 200);
  });

  test("reality pages are IMMUTABLE: redact then undo replay with ZERO refetches, both client-side (Handoff C)", { tag: "@timing" }, async ({ page, request }) => {
    // The rev-keyed inverse of the 2026-07-19 stale-redact test. Pages are raw FILE
    // audio now — a track redact changes only the client's seq→raw mapping, so the
    // post-redact replay must play the hole from the SAME decoded pages (zero fetches),
    // and undoing the redact must restore the audio with zero fetches too.
    const audition: string[] = [];
    page.on("request", (r) => { if (/\/audition\?.*track=/.test(r.url())) audition.push(r.url()); });
    const playPause = async (): Promise<void> => {
      await page.evaluate(() => (document.querySelector("#play") as HTMLButtonElement).click());
      await page.waitForFunction(() => (window as FstWin).__fst().playing === true, undefined, { timeout: 30_000 });
      await page.evaluate(() => (document.querySelector("#play") as HTMLButtonElement).click());
      await page.waitForFunction(() => !(window as FstWin).__fst().playing, undefined, { timeout: 10_000 });
    };
    await playPause();
    expect((await page.evaluate(() => (window as FstWin).__fst())).reality.lastPath, "baseline play took the client path").toBe("client");
    const afterCold = audition.length;
    expect(afterCold, "cold start fetched lane pages").toBeGreaterThan(0);
    // every replay below re-parks the head at 0 so all plays cover the SAME window
    const goHome = async (): Promise<void> => { await page.locator("#goto").fill("0:00"); await page.locator("#goto").press("Enter"); };
    await goHome();
    await playPause();
    expect(audition.length, "warm replay fetches nothing").toBe(afterCold);

    const totalBefore = (await page.evaluate(() => (window as FstWin).__fst())).total;
    const redactResp = page.waitForResponse((r) => r.url().includes("/edit/redact"));
    await page.locator("#probbody tr.redact").first().getByRole("button", { name: /^Redact / }).click();
    expect((await redactResp).ok()).toBeTruthy();
    await expect.poll(async () => redactOthers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(0);
    expect((await page.evaluate(() => (window as FstWin).__fst())).total, "a track redact is length-preserving").toBeCloseTo(totalBefore, 3);

    // Disarm the band the Redact click armed and park the head back at 0 — same window.
    await page.keyboard.press("Escape");
    await goHome();
    await playPause();
    expect((await page.evaluate(() => (window as FstWin).__fst())).reality.lastPath, "post-redact play stays client-side").toBe("client");
    expect(audition.length, "the redact is pure schedule math — replay refetched NOTHING").toBe(afterCold);

    // undo the redact: replay restores the audio, still zero refetches (pages immutable)
    await page.locator("#undoBtn").click();
    await expect.poll(async () => redactOthers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(1);
    await page.keyboard.press("Escape"); // the undo re-arm must not bound the replay
    await goHome();
    await playPause();
    expect((await page.evaluate(() => (window as FstWin).__fst())).reality.lastPath, "post-undo play stays client-side").toBe("client");
    expect(audition.length, "undo restored audio with ZERO refetches").toBe(afterCold);

    // redo the redact: the hole comes back, still from the same decoded pages
    await page.locator("#redoBtn").click();
    await expect.poll(async () => redactOthers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(0);
    await page.keyboard.press("Escape"); // a redo re-arm must not bound the replay
    await goHome();
    await playPause();
    expect((await page.evaluate(() => (window as FstWin).__fst())).reality.lastPath, "post-redo play stays client-side").toBe("client");
    expect(audition.length, "redo re-applied the hole with ZERO refetches").toBe(afterCold);
  });

  test("reality gap: a redact plays CLIENT-SIDE inside the confirm gap — zero /audio, no defer (Handoff C)", { tag: "@timing" }, async ({ page }) => {
    // The inverse of the pre-C cold-lane fallback test (assertion FLIPPED, not weakened):
    // the schedule derives from the locally-applied doc and the raw pages are immutable,
    // so a play inside the confirm gap needs neither the /audio fallback nor the
    // awaitServerTruth defer — the silenced word is gone the instant the edit applies.
    // warm pages first (so the gap play is the page-cache steady state)
    await page.evaluate(() => (document.querySelector("#play") as HTMLButtonElement).click());
    await page.waitForFunction(() => (window as FstWin).__fst().playing === true, undefined, { timeout: 30_000 });
    await page.evaluate(() => (document.querySelector("#play") as HTMLButtonElement).click());
    await page.waitForFunction(() => !(window as FstWin).__fst().playing, undefined, { timeout: 10_000 });
    let redactRespAt = 0;
    const audioReqs: number[] = [];
    await page.route("**/edit/redact", async (r) => {
      await new Promise((res) => setTimeout(res, 1500));
      redactRespAt = Date.now();
      await r.continue();
    });
    page.on("request", (r) => { if (r.url().includes("/audio?comp=")) audioReqs.push(Date.now()); });

    await page.locator("#probbody tr.redact").first().getByRole("button", { name: /^Redact / }).click();
    await page.evaluate(() => (document.querySelector("#play") as HTMLButtonElement).click()); // inside the gap
    await page.waitForFunction(() => (window as FstWin).__fst().playing === true, undefined, { timeout: 30_000 });
    const playingAt = Date.now();
    const live = await page.evaluate(() => (window as FstWin).__fst());
    expect(live.reality.active, "the gap play took the CLIENT path").toBe(true);
    expect(live.reality.lastPath).toBe("client");
    expect(playingAt, "playback started BEFORE the confirm landed — no defer").toBeLessThan(redactRespAt || Infinity);
    expect(audioReqs.length, "zero /audio requests — the fallback never fired").toBe(0);
    await page.keyboard.press("Space"); // pause before handing back
    await expect.poll(() => redactRespAt, { timeout: 10_000 }).toBeGreaterThan(0); // the held confirm released before the afterEach undo
    await page.unroute("**/edit/redact");
  });

  test("audition (⌘Z symmetry, length-preserving): undoing a redact re-arms around the restored track span", async ({ page, request }) => {
    const row = redactOthers(await getLintRows(request))[0];
    expect(row, "fixture has a mute row").toBeTruthy();

    const redactResp = page.waitForResponse((r) => r.url().includes("/edit/redact"));
    await page.locator("#probbody tr.redact").first().getByRole("button", { name: /^Redact / }).click();
    expect((await redactResp).ok()).toBeTruthy();
    await expect.poll(async () => redactOthers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(0);

    // disarm whatever the row interaction armed, so the only thing that can arm below IS the undo re-arm
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => (window as FstWin).__fst().aud.range)).toBeNull();

    // a redact is length-preserving: the comp layout doesn't move, but the undo restores lane
    // audio — the refClips diff must arm a real-width range near the finding
    await page.locator("#undoBtn").click();
    await expect.poll(async () => redactOthers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(1);
    await page.waitForFunction(() => { const s = (window as FstWin).__fst();
      return s.aud.range && (s.aud.range[1] - s.aud.range[0]) > 0.02; }, undefined, { timeout: 30_000 });
    if (row.compTime != null) {
      const range = await page.evaluate(() => (window as FstWin).__fst().aud.range);
      expect(range![0], "re-arm lands near the restored finding").toBeLessThan(row.compTime + 3);
      expect(range![1]).toBeGreaterThan(row.compTime - 3);
    }
  });

  test("audition (slices 3+4): gutter drag arms without editing (create + edge-resize); L loops past the bound; Esc clears loop", async ({ page, request }) => {
    // count every write the gesture could fire — the gutter must NEVER edit
    let editPosts = 0;
    page.on("request", (r) => { if (r.method() === "POST" && /\/(edit\/|undo|redo)/.test(r.url())) editPosts++; });

    // drag in the gutter strip → arms a range, no edit. The gutter is the header band BELOW
    // the overview strip and the marker lane: device-px y in [OVERB+MARKB, RB) =
    // [28+46, 40+28+46) (client/widgets/fold.ts), and the client draws at a FIXED DPR of 2
    // (client/main.ts), whatever the screen's. Aim at its middle: 94 device px = 47 CSS px.
    const g = await page.evaluate(() => { const r = (document.querySelector("#fold") as HTMLElement).getBoundingClientRect();
      return { left: r.left, top: r.top }; });
    const gy = g.top + (28 + 46 + 20) / 2;
    await page.mouse.move(g.left + 300, gy);
    await page.mouse.down();
    await page.mouse.move(g.left + 380, gy, { steps: 8 });
    await page.mouse.up();
    const armed = await page.evaluate(() => (window as FstWin).__fst().aud);
    expect(armed.range, "gutter drag arms a range").toBeTruthy();
    expect(armed.source, "a manual drag declares gutter provenance (no finding attached)").toBe("gutter");
    expect(armed.hasFinding).toBe(false);
    const w0 = armed.range![1] - armed.range![0];
    expect(w0).toBeGreaterThan(0.5);

    // grab the range's END edge in the gutter and pull it right → the range grows, still no edit
    const endX = await page.evaluate(() => { const s = (window as FstWin).__fst();
      const r1 = s.aud.range![1];
      const seg = s.segs.find((x) => x.outStart != null && x.outEnd != null && r1 >= x.outStart && r1 <= x.outEnd && x.w > 0);
      if (!seg) return null; const px = seg.x + ((r1 - seg.outStart!) / (seg.outEnd! - seg.outStart!)) * seg.w;
      return px - s.scrollX; });
    expect(endX, "range end is on-screen").not.toBeNull();
    await page.mouse.move(g.left + endX!, gy);
    await page.mouse.down();
    await page.mouse.move(g.left + endX! + 60, gy, { steps: 6 });
    await page.mouse.up();
    const resized = await page.evaluate(() => (window as FstWin).__fst().aud.range);
    expect(resized![1] - resized![0], "edge-drag grew the range").toBeGreaterThan(w0 + 0.2);

    // L arms the loop; Space plays the band; at the band end it wraps to the band start
    // (keeps playing below the bound) instead of stopping
    await page.keyboard.press("l");
    expect(await page.evaluate(() => (window as FstWin).__fst().aud.loop)).toBe(true);
    await page.keyboard.press("Space");
    await page.waitForFunction(() => (window as FstWin).__fst().playing === true, undefined, { timeout: 20_000 });
    const looping = await page.evaluate(() => (window as FstWin).__fst().aud);
    expect(Math.abs(looping.stopAtC! - looping.range![1]), "the bound IS the band end").toBeLessThan(0.01);
    await page.waitForFunction((r) => { const w = window as unknown as FstWin & { __audMaxHead?: number }; const s = w.__fst();
      w.__audMaxHead = Math.max(w.__audMaxHead || 0, s.headC);
      return w.__audMaxHead > r.b - 0.3 && s.headC < (r.a + r.b) / 2 && s.playing === true && !s.aud.stoppedAtEnd;
    }, { a: looping.range![0], b: looping.range![1] }, { timeout: 90_000 });

    // Space pauses (and the pause CLEARS the stop bound, so a later plain #play resume can't
    // re-stop at a stale audition bound); Esc disarms and clears the loop; and the whole
    // gesture wrote NOTHING
    await page.keyboard.press("Space");
    await page.waitForFunction(() => (window as FstWin).__fst().playing === false, undefined, { timeout: 10_000 });
    expect(await page.evaluate(() => (window as FstWin).__fst().aud.stopAtC), "pause clears the stop bound").toBeNull();
    await page.keyboard.press("Escape");
    const off = await page.evaluate(() => (window as FstWin).__fst().aud);
    expect(off.range).toBeNull();
    expect(off.loop).toBe(false);
    expect(editPosts, "the gutter/loop gesture must never fire a write").toBe(0);
    const st = await editState(request);
    expect(st.undo, "no edit landed on the undo stack").toBe(0);
  });
});
