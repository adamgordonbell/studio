// client/widgets/music.ts — Music mode: the music as something to work on, and speech as what it goes under.
//
// Owns the #music canvas, its camera (the store's `music` slice), and what a drag on it holds. The lanes that cut
// are hidden while it is on, and main.ts holds back their keys, so nothing here takes speech away: a clip can be
// pushed along, with a space before it, and that is all. What is drawn and what is under the pointer is
// client/music-frame.ts; a drag shows what it would do and makes one edit when it is let go.
import { store } from "../store.js";
import { exec, type Ctx, type Widget } from "../registry.js";
import { A, context2d } from "../dom.js";
import { showHint } from "../hint.js";
import { zoomFactor } from "../wheel-zoom.js";
import { zoomBucket } from "../peaks.js";
import { DPR } from "../paint.js";
import { createTilePainter } from "../tile-painter.js";
import type { MusicAudio } from "../music-audio.js";
import { playEnd } from "../music-schedule.js";
import { bedAlong, bedOver, landsLater } from "../../lib/fst/music-landing.js";
import { clampCam, gridOf, lengthBy, levelBy, moveBy, musicFrame, musicHitAt, shiftBy, timeAt, type Held, type MusicFrame, type MusicTarget } from "../music-frame.js";
import { musicTip, paintMusic, TEXT_FONT } from "../music-paint.js";
import { holds, srcOf } from "../../lib/coordinate-clock.js";
import { later, plus, type CompT } from "../../lib/clock-types.js";
import { pieceIn } from "../../lib/fst/layout.js";
import { bedAfter, type BedChange } from "../../lib/fst/music-edits.js";
import type { MusicBed } from "../../lib/fst/music-view.js";
import { splitSpot } from "../../lib/fst/space-edits.js";
import type { KeptSegment } from "../../lib/fst/types.js";
import { heardWords, voiceClips, type HeardWord, type VoiceClip } from "../../lib/fst/voice-lane.js";
import { pickCompByName } from "../../lib/pick-comp.js";
import type { ResolvedProject } from "../../lib/types.js";

export interface MusicDeps {
  startAt: (c: CompT) => void;
  pauseComp: () => void;
  audio: MusicAudio;
  /** the lanes that cut, drawn again when they are back */
  back: () => void;
  /** the mode is on, or off again */
  changed: () => void;
  EDIT: boolean;
}
export interface MusicWidget {
  widget: Widget;
  draw: () => void;
  /** a file has come in, or the page has another size */
  redraw: () => void;
  frame: () => MusicFrame | null;
}

/** px — a press that moves less is a click */
const CLICK_PX = 4;
/** the rows of problems and History keep this much of the page */
const LIST_PX = 150, FOOTER_PX = 46, LEAST_PX = 330;
const SPLIT_SHOWN_MS = 2_500;

export function createMusic({ startAt, pauseComp, audio, back, changed, EDIT }: MusicDeps): MusicWidget {
  const M = store.state.music, V = store.state.view, PB = store.state.playback, SY = store.state.sync, D = store.state.doc;
  const tiles = createTilePainter(redraw), widths = new Map<string, number>();
  let last: MusicFrame | null = null, held: Held | null = null, hover: MusicTarget | null = null, headWas = -1, waiting = false, split: { at: CompT; until: number } | null = null;

  // ── the speech, worked out once for a document ──
  let speech: { of: ResolvedProject | null; comp: string; words: HeardWord[]; clips: VoiceClip[]; segs: Map<string, KeptSegment> } = { of: null, comp: "", words: [], clips: [], segs: new Map() };
  function speechNow() {
    const of = D.resolved;
    if (speech.of === of && speech.comp === V.comp) return speech;
    const rc = of && pickCompByName(of.compositions, V.comp);
    speech = { of, comp: V.comp, words: of && rc ? heardWords(of, rc) : [], clips: rc ? voiceClips(rc) : [], segs: new Map(V.segs.flatMap((s) => (s.type === "kept" ? [[s.tauId, s] as const] : []))) };
    return speech;
  }

  // ── drawing ──
  function measure(ctx: CanvasRenderingContext2D, text: string): number {
    let w = widths.get(text);
    if (w === undefined) { if (widths.size > 20_000) widths.clear(); ctx.font = TEXT_FONT; widths.set(text, w = ctx.measureText(text).width); }
    return w;
  }
  function size(): { w: number; h: number } {
    const c = A("#music"), w = c.clientWidth, h = Math.max(LEAST_PX, Math.floor(window.innerHeight - c.getBoundingClientRect().top - LIST_PX - FOOTER_PX)), cw = Math.floor(w * DPR), ch = Math.floor(h * DPR);
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; c.style.height = `${h}px`; }
    return { w, h };
  }
  const end = (): CompT => playEnd(V.total, V.beds);
  /** The playhead kept in sight: a page on as it plays, and into the middle when something else has moved it. */
  function follow(w: number): void {
    const x = (PB.headC - M.left) * M.pxps, playing = PB.going?.on === "comp";
    if (held || PB.headC === headWas) return;
    headWas = PB.headC;
    if (playing ? PB.follow && (x < 0 || x > w * 0.92) : x < 0 || x > w) M.left = PB.headC - (w / M.pxps) * (playing ? 0.08 : 0.4);
  }
  function draw(): void {
    if (!M.mode) return;
    const box = size(), ctx = context2d(A("#music"));
    if (!box.w) return;
    follow(box.w);
    Object.assign(M, clampCam(M, box.w, end()));
    const { words, clips, segs } = speechNow();
    last = musicFrame({ cam: M, size: box, words, clips, beds: V.beds, total: V.total, end: end(), head: PB.headC, held, measure: (t) => measure(ctx, t) });
    const showing = split && !held && performance.now() < split.until ? (split.at - M.left) * M.pxps : null;
    paintMusic(ctx, last, {
      file: audio.file,
      voice(c, tauId, x, w, y, h) {
        const s = segs.get(tauId), from = Math.max(0, x), to = Math.min(box.w, x + w);
        if (!s || to <= from) return;
        const at = (px: number): number => s.sourceStart + ((px - x) / w) * (s.sourceEnd - s.sourceStart);
        tiles.wave(c, "p", { ref: s.sourceId, track: "", bucket: zoomBucket(M.pxps) }, at(from), at(to), { x: from, y, w: to - from, h }, "#8794ab", 1.6);
      },
    }, hover, showing);
    const n = V.beds.length;
    A("#musicstat").textContent = `${n === 0 ? "no beds in this composition" : n === 1 ? "1 bed" : `${n} beds`} · drag a clip for space before it · S splits at the playhead · b goes back to cutting`;
  }
  function redraw(): void {
    if (waiting || !M.mode) return;
    waiting = true;
    requestAnimationFrame(() => { waiting = false; draw(); });
  }

  // ── the mode ──
  function toggle(): void {
    M.mode = !M.mode;
    document.body.classList.toggle("musicmode", M.mode);
    A("#musicMode").classList.toggle("on", M.mode);
    A("#musicMode").blur();
    if (M.mode) {
      // nothing picked on the other lanes is left for a key to act on
      exec("sel.clear"); exec("edge.clear"); exec("focus.comp"); V.pick = null;
      headWas = PB.headC;
      M.left = PB.headC - (A("#music").clientWidth / M.pxps) * 0.3;
      draw();
    } else { held = null; last = null; back(); }
    changed();
  }
  /** Into the mode, with the playhead there: what plays goes on from there. */
  function open(t: CompT): void {
    exec("aud.disarm");
    if (PB.going?.on === "comp") startAt(t);
    else PB.headC = t;
    if (!M.mode) toggle();
    else draw();
  }

  // ── S ──
  function splitHere(): void {
    if (!M.mode || !EDIT || SY.frozen) return;
    const t = PB.headC, seg = V.segs.find((s): s is KeptSegment => s.type === "kept" && holds(s.outStart, s.outEnd, t)), on = D.resolved;
    if (!seg || !on) { showHint("no clip at the playhead: this is a space already", true); return; }
    const spot = splitSpot(on, V.comp, seg.tauId, srcOf(pieceIn(seg), t));
    if (typeof spot === "object") { showHint(spot.why, true); return; }
    const at = plus(seg.outStart, (spot - seg.sourceStart) / (seg.speed ?? 1)), next = speechNow().words.find((w) => w.start >= at - 0.002);
    split = { at, until: performance.now() + SPLIT_SHOWN_MS };
    setTimeout(redraw, SPLIT_SHOWN_MS + 30);
    exec("edit.split", { tauId: seg.tauId, at: spot, bare: `split${next ? ` before “${next.text}”` : ""}: drag the clip after it to open a space` });
  }

  // ── the pointer ──
  const at = (e: MouseEvent): { x: number; y: number } => { const r = A("#music").getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  /** what the button went down on, and where; `go`: it has moved far enough to be a drag */
  let press: { x: number; y: number; on: MusicTarget; go: boolean } | null = null;
  const canEdit = (): boolean => EDIT && !SY.frozen;

  /** What a drag of what was pressed comes to, `dx` and `dy` px on. */
  function take(on: MusicTarget, dx: number, dy: number, free: boolean): Held | null {
    const { words, clips } = speechNow(), doc = D.resolved;
    const after = (bed: MusicBed, change: BedChange): MusicBed | null => { try { return doc && bedAfter(doc, V.comp, bed, change); } catch { return null; } };
    switch (on.kind) {
      case "bed": return { on: "bed", bed: on.bed, ...moveBy(on.bed, dx, M, { words, clips }, V.total, free) };
      case "line": return { on: "level", bed: on.bed, by: levelBy(dy, last?.music.h ?? 300) };
      case "edge": {
        const { by, why } = lengthBy(on.bed, on.edge, dx, M);
        if (held?.on === "length" && held.by === by) return why === held.why ? held : { ...held, why };
        const now = Math.abs(by) < 1e-6 ? on.bed : after(on.bed, { do: "length", by, edge: on.edge });
        return now ? { on: "length", bed: on.bed, edge: on.edge, by, after: now, why } : held;
      }
      case "clip": {
        if (on.clip.first) return null;
        const bed = bedOver(V.beds, on.clip.start), grid = held?.on === "clip" ? held.grid : bed ? gridOf(bed) : [], first = words.find((w) => w.tauId === on.clip.tauId)?.start ?? on.clip.start;
        const { by, snap } = shiftBy(on.clip, first, dx, M, grid, free, landsLater(V.beds, words, on.clip)?.bar ?? null), along = bedAlong(V.beds, words, on.clip, by);
        const goes = held?.on === "clip" && held.by === by ? held.goes : along && after(along, { do: "length", by, edge: "end" });
        return { on: "clip", clip: on.clip, by, grid, snap, goes };
      }
      case "overview": case "empty": return null;
    }
  }
  /** The edit a drag comes to when it is let go. */
  function drop(h: Held): void {
    const ids = (b: MusicBed): string[] => b.layers.map((l) => l.id);
    if (h.on === "level") { if (h.by !== 1) exec("edit.music", { bed: ids(h.bed), change: { do: "level", by: h.by } }); return; }
    if (Math.abs(h.by) < 0.004) return;
    if (h.on === "bed") exec("edit.music", { bed: ids(h.bed), change: { do: "move", to: later(plus(h.bed.start, h.by), plus(h.bed.start, -h.bed.start)) } });
    else if (h.on === "length") exec("edit.music", { bed: ids(h.bed), change: { do: "length", by: h.by, edge: h.edge } });
    else exec("edit.music", { bed: h.goes ? ids(h.goes).filter((id) => V.beds.some((b) => b.layers.some((l) => l.id === id))) : [], change: { do: "space", clip: h.clip.tauId, by: h.by } });
  }
  function look(t: number): void { M.left = t - (last?.size.w ?? 0) / M.pxps / 2; draw(); }
  function seek(x: number): void {
    const t = timeAt(M, x), to = t > end() ? end() : t;
    exec("aud.disarm");
    headWas = to;
    if (PB.going?.on === "comp") { startAt(to); return; }
    PB.headC = to; draw();
  }

  function down(e: MouseEvent): void {
    if (!last || e.button !== 0 || e.ctrlKey) return;
    e.preventDefault();
    const { x, y } = at(e);
    press = { x, y, on: musicHitAt(last, x, y), go: false };
    if (press.on.kind === "overview") { press.go = true; look(press.on.t); }
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up); window.addEventListener("keydown", quit, true);
  }
  function move(e: MouseEvent): void {
    if (!press || !last) return;
    const { x, y } = at(e), dx = x - press.x, dy = y - press.y;
    if (press.on.kind === "overview") { look((x / last.size.w) * last.whole); return; }
    if (!press.go && Math.hypot(dx, dy) < CLICK_PX) return;
    if (!press.go && canEdit() && press.on.kind !== "empty") pauseComp();   // what is dragged is not dragged away from under the ear
    press.go = true;
    if (!canEdit()) return;
    if (press.on.kind === "clip" && press.on.clip.first) { showHint("nothing plays before the first clip, so it stays. Split it with S and drag the second half", true); return; }
    held = take(press.on, dx, dy, e.altKey);
    draw();
  }
  function letGo(): void { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); window.removeEventListener("keydown", quit, true); press = null; }
  function up(e: MouseEvent): void {
    const was = press, h = held;
    letGo();
    held = null;
    if (was && !was.go) { seek(was.x); return; }
    if (h) drop(h);
    hovering(e); draw();
  }
  /** Esc puts back what is held. */
  function quit(e: KeyboardEvent): void { if (e.code !== "Escape") return; e.preventDefault(); e.stopPropagation(); letGo(); held = null; draw(); }

  const CURSOR: Record<MusicTarget["kind"], string> = { overview: "pointer", edge: "ew-resize", line: "ns-resize", bed: "grab", clip: "grab", empty: "" };
  function hovering(e: MouseEvent): void {
    if (press || !last || !M.mode) return;
    const { x, y } = at(e), c = A("#music"), hit = y < 0 || y > last.size.h || x < 0 || x > last.size.w ? null : musicHitAt(last, x, y);
    c.style.cursor = !hit || (!EDIT && hit.kind !== "overview") || (hit.kind === "clip" && hit.clip.first) ? "" : CURSOR[hit.kind];
    c.title = musicTip(hit, EDIT);
    const name = (t: MusicTarget | null): string => (!t ? "" : `${t.kind}${"bed" in t ? t.bed.id : ""}${"clip" in t ? t.clip.tauId : ""}`), changed = name(hit) !== name(hover);
    hover = hit;
    if (changed) redraw();
  }
  function wheel(e: WheelEvent): void {
    e.preventDefault();
    const { x } = at(e);
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      const t = M.left + x / M.pxps;
      M.pxps = clampCam({ pxps: M.pxps * zoomFactor(e), left: 0 }, last?.size.w ?? 0, end()).pxps;
      M.left = t - x / M.pxps;
    } else M.left += (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) / M.pxps;
    headWas = PB.headC;
    draw();
  }

  const widget: Widget = {
    id: "music",
    mount(_: Ctx) {
      const c = A("#music");
      c.addEventListener("mousedown", down);
      c.addEventListener("mousemove", hovering);
      c.addEventListener("mouseleave", () => { hover = null; redraw(); });
      c.addEventListener("wheel", wheel, { passive: false });
      // a double click is one: `detail` counts the clicks of a quick row
      A("#musicMode").onclick = (e) => { if (e.detail < 2) exec("music.mode"); };
    },
    commands: [{ id: "music.mode", run: toggle }, { id: "music.open", run: open }, { id: "music.split", run: splitHere }],
  };
  return { widget, draw, redraw, frame: () => last };
}
