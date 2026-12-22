// client/widgets/fold.ts — the fold-lane widget.
//
// The last canvas to extract. Owns the top (composition) fold lane end-to-end: its GEOMETRY
// (compToX/xToComp/xToCompC/segAtBiasAfter/visWin), the LAYOUT + CAMERA (relayout/clampScroll/
// lastFoldBucket, the fixed-grid queue-flush guard), the rAF-coalesced repaint SCHEDULER
// (scheduleDraw — fold-internal, driving the tile pipeline's deferred repaints), the TILE PIPELINE (refParam/
// enqueueTile/drawWaveSlice/drawWaveBlendSlice/drawTiled/tilesPeak + modeCh/blendCol/TRACKRGB),
// the PAINTER (draw) with its label family (labelsCache/getLabels/drawLabels/drawFreedom +
// FREE_KINDS/edgeFree/freeTick), the ZOOM (setZoom/updateZoomLabel), the NAV (ensureVisible/jumpTo/
// jumpToProblem), the clip-edge TRIM DRAG (segEdgeX/edgeCands/edgeHit/xToSrc/snapRange/outwardGapIdx/
// clientContentX/winDragMove/winDragUp), the MARQUEE (SEL_MIN/clearSel/selMove/selUp/updateSelBar/
// selbar/selBtn), and drawEditOverlay — plus the #fold canvas event handlers (click/dblclick/wheel/
// mousemove/mousedown), wired at mount.
//
// It reads the store slices directly (PB/V/IX/SEL/PR/PF/SY). The peaks imports it needs are the
// tile FETCH+PAINT+bucket set (enqueueFetch/clearFetchQueue/tileSec/zoomBucket/tileBins/tileKey/
// getTile/putTile/nearestTile); main.ts keeps only what loadSegs/SSE still use (invalidate/resetInflight/
// clearFetchQueue). clearFetchQueue is imported in BOTH (relayout here, loadSegs there).
//
// SEAM (main wires widgets; widgets never import each other):
//   Outbound (widget -> transport, via deps): startAt (#fold click, mid-play seek), audition
//     (#fold dblclick), unfocusSrc (jumpTo/jumpToProblem/#fold click relock).
//   Outbound (widget -> source-lane, via deps): laneInfo() — updateSelBar reads the lane geometry
//     the source-lane widget stashes each frame (a getter; a widget never imports another widget).
//   Outbound (widget -> edits-controller, via COMMANDS): the trim-drag commit dispatches
//     exec("edit.trim", {tauId,edge,toSrcTime,orig}) — the actual optimistic/round-trip write
//     lives in edits-controller.ts (doTrim). The selection action-bar buttons dispatch
//     exec("sel.deleteOrSilence"), also registered there (doDeleteSel/doSilenceSel).
//   Inbound to the tile helpers (widget -> source-lane): main.ts passes THIS widget's tilesPeak/
//     drawTiled/refParam/getLabels/drawLabels/drawFreedom/updateZoomLabel/updateSelBar/compToX/
//     clampScroll/ensureVisible/jumpTo/draw through to the source-lane + transport deps (forwarders),
//     since the source lane's drawSrc and transport's tick share them. main wires; widgets don't import.
//   Commands registered HERE: fold.showRange (jumpToProblem — problems.ts execs it, replacing main's
//     old stub) and sel.clear (clearSel — the Escape keydown execs it).
//
// The pure formatters (fmtR/fmtDur/niceStep) + rangeIn are imported straight from the leaf
// ../util.js (a widget may import a leaf module). The layer helpers (LON/labelKey) stay in
// main.ts with the sidebar/layers plumbing and ride in via deps;
// so do the shared paint constants (DPR/WORD_MIN_PXPS/COL/RAWCOL/TRACKCOLS) and the EDIT write flag.
// Fold-only constants (RB/FOLDH/MARK_*/HANDLE_PX/SNAP_SEC/TRIM_MIN/SEL_MIN) move in with the code.
//
// __fst stays in main.ts (Ground rules — hook shapes frozen), assembled from V.*/SEL.* store reads.
//
// This module joins the STRICT tsconfig program (client/tsconfig.check.json). The bodies below are
// the verbatim main.ts functions; only minimal honest annotations were added to satisfy strict
// (number-typed params, `!` non-null narrowings on the optional SegLike time fields the sole callers
// already guarantee, the tile-bin and /labels wire types, and a literal-key cast on the foldSel[mode] write).
// No logic was restructured; the dense style is preserved.

import { store, type SegLike, type LintRowLike } from "../store.js";
import { asComp, asSeq } from "../time.js";
import { exec, type Widget, type Ctx } from "../registry.js";
import { enqueueFetch, clearFetchQueue, tileSec, tileSpan, zoomBucket, tileBins, tileKey, getTile, putTile, nearestTile,
  type EditorTileKind, type WaveTileKind, type TileMode, type WaveMode, type LabelsReply } from "../peaks.js";
import { fmt, fmtR, fmtDur, niceStep, rangeIn } from "../util.js";
import { A } from "../dom.js";
import { u } from "../mount.js";
import type { SeqLabel } from "../../lib/labels.js";
import type { PeakBin, BlendBin } from "../../lib/audio/buffer-math.js";
import type { TrackRefId } from "../../lib/id-types.js";
import { isSped, roomAround, spedInComp, spedInSource, SPED_WHY } from "../../lib/fst/sped-clips.js";

/** the per-frame source-lane geometry updateSelBar reads (source-lane owns it; a getter is passed) */
type LaneInfoLike = { NT: number; names: string[]; trackIds: TrackRefId[]; ref: string | null; cssH: number; rulerCss: number; silencePv?: { s0: number; s1: number }[] | null } | null;

export interface FoldDeps {
  /** seek + play the comp transport at comp-time c (transport.startAt) — #fold click mid-play */
  startAt: (c: number) => void;
  /** fire-and-forget /audition of [s0,s1] on ref (transport.audition) — #fold dblclick */
  audition: (s0: number, s1: number, ref?: string | null) => void;
  /** relock the source panel to the comp transport (transport.unfocusSrc) — nav + #fold click */
  unfocusSrc: () => void;
  /** the source-lane's per-frame lane geometry (source-lane.laneInfo) — updateSelBar reads it */
  laneInfo: () => LaneInfoLike;
  /** layer on? — reads PF.layerOn (main.ts LON, shared with source-lane/sidebar) */
  LON: (id: string) => boolean;
  /** (lane,kind) -> stable persistence/LON key (main.ts labelKey, shared with source-lane) */
  labelKey: (lane: string, kind: string) => string;
  /** (kind) -> {line,fill} label colour (main.ts labelColour, part of the sidebar/layers plumbing) */
  labelColour: (kind: string) => { line: string; fill: string };
  /** --allow-write flag: gates the trim-drag/marquee gestures + the edit overlays (main.ts EDIT) */
  EDIT: boolean;
  /** device pixel ratio for the canvas (main.ts DPR) */
  DPR: number;
  /** below this px/s, word marks are hidden (main.ts WORD_MIN_PXPS) */
  WORD_MIN_PXPS: number;
  /** clip-kind colours {keep,cut,silence} (main.ts COL) */
  COL: { keep: string; cut: string; silence: string };
  /** raw edit-boundary marker colour (main.ts RAWCOL) */
  RAWCOL: string;
  /** one bright colour per source track (main.ts TRACKCOLS) — the blend-wave palette */
  TRACKCOLS: string[];
}

export interface FoldWidget {
  widget: Widget;
  /** immediate fold repaint (transport tick/edits/sidebar/collapse/hash call it via a forwarder) */
  draw: () => void;
  /** relayout the fold lane (loadSegs/collapse/hash call it via a forwarder) */
  relayout: () => void;
  /** clamp V.scrollX + sync the scrollbar (transport dep + collapse/hash via forwarders) */
  clampScroll: () => void;
  /** comp-time -> content px (transport + source-lane deps + collapse/hash via forwarders) */
  compToX: (t: number) => number;
  /** scroll only if the target is off-screen (transport dep + reseatAtSeam via a forwarder) */
  ensureVisible: (t: number) => void;
  /** navigation jump: select + center on comp-time t (transport dep via a forwarder) */
  jumpTo: (t: number) => void;
  /** pick the playable segment containing t, biased after a cut (reseatAtSeam via a forwarder) */
  segAtBiasAfter: (t: number) => number;
  /** "&ref=<id>" query builder (transport dep via a forwarder) */
  refParam: (ref: string | null | undefined) => string;
  /** peak amplitude across a source span for autoscale (source-lane dep via a forwarder) */
  tilesPeak: (kind: WaveTileKind, ref: string, track: string, srcT0: number, srcT1: number, bucket: number) => number;
  /** paint a waveform from grid tiles (source-lane dep via a forwarder) */
  drawTiled: (ctx: CanvasRenderingContext2D, kind: EditorTileKind, ref: string, track: string, srcT0: number, srcT1: number, x: number, w: number, bucket: number, y0: number, h: number, col: string | null, gain: number, bands?: number) => void;
  /** per-lane labeled spans (source-lane dep via a forwarder) */
  getLabels: (key: string | number, ref?: string | null) => LabelsReply | null;
  /** paint the labeled-kind spans (source-lane dep via a forwarder) */
  drawLabels: (ctx: CanvasRenderingContext2D, lane: string, labels: SeqLabel[], xOf: (t: number) => number, vis: (a: number, b: number) => boolean, y0: number, y1: number, showText: boolean) => void;
  /** paint the edge-freedom overlay (source-lane dep via a forwarder) */
  drawFreedom: (ctx: CanvasRenderingContext2D, labels: SeqLabel[], xOf: (t: number) => number, vis: (a: number, b: number) => boolean, y0: number, y1: number, showDb: boolean) => void;
  /** refresh the #zoomval readout (source-lane dep via a forwarder) */
  updateZoomLabel: () => void;
  /** reposition the floating selection action bar (source-lane dep via a forwarder) */
  updateSelBar: () => void;
  /** the marquee move handler (source-lane's lane-marquee mousedown attaches it, via a forwarder) */
  selMove: (e: MouseEvent) => void;
  /** the marquee up handler (source-lane's lane-marquee mousedown attaches it, via a forwarder) */
  selUp: () => void;
  /** clear both marquee selections (autoRefresh calls it via a forwarder; sel.clear execs it) */
  clearSel: () => void;
}

export function createFold(deps: FoldDeps): FoldWidget {
  const { startAt, audition, unfocusSrc, laneInfo, LON, labelKey,
    labelColour, EDIT, DPR, WORD_MIN_PXPS, COL, RAWCOL, TRACKCOLS } = deps;
  const PB = store.state.playback;
  const V = store.state.view;
  const IX = store.state.interaction;
  const SEL = store.state.selection;
  const PR = store.state.problems;
  const PF = store.state.prefs;
  const SY = store.state.sync;

  // drawSrc arrives via the sanctioned Ctx handle at mount (the source-lane painter lives in
  // widgets/source-lane.ts). Captured here so the verbatim bodies can call drawSrc() unchanged.
  let drawSrc: () => void = () => {};

  // ── fold-lane constants (moved in with the code) ──────────────────────────
  // MARKB — the lint marker lane: a dedicated strip at the TOP of the header band, above the
  // time labels and the audition gutter. Markers live in the ruler (the Audition idiom) rather
  // than over the waveform, because reading the waveform is how a cut gets judged.
  // Device pixels, like every coordinate here (the canvas is FOLDH*DPR tall).
  // OVERB — the whole-episode overview strip, at the very top and NOT scrolled: at the
  // default 32px/s a ~1400px lane shows ~44s of a 59-minute episode, so the scrolled marker
  // lane can only ever answer "what is near here", never "where are the problems". The
  // overview maps the entire composition across the canvas width so the whole distribution
  // is visible at once, with the current viewport drawn as a window you can click to move.
  // MARKB — the scrolled marker lane, aligned to the audio directly beneath it.
  const FOLDH = 260, OVERB = 28, MARKB = 46, RB = 40 + OVERB + MARKB;
  /** smallest fold height (CSS px) the resize strip may set: the strips above the clips + a usable clip band */
  const FOLD_MIN = 160;
  /** top of the scrolled marker lane (the overview owns [0, OVERB)) */
  const MARKTOP = OVERB;
  const MARK_SEC = 5, MARK_MIN = 44, MARK_MAX = 300; // collapsed-skip ~5s-conceptual width, scales with zoom, floored/capped
  const TRACKRGB = TRACKCOLS.map(h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]);
  function blendCol(fracs: number[]){ let r=0,g=0,b=0,t=0; for(let i=0;i<fracs.length;i++){const w=fracs[i],c=TRACKRGB[i%TRACKRGB.length];r+=c[0]*w;g+=c[1]*w;b+=c[2]*w;t+=w;}
    if(t<=0)return TRACKCOLS[0]; return "rgb("+Math.round(r/t)+","+Math.round(g/t)+","+Math.round(b/t)+")"; }

  // [lo,hi) indices of V.words with start-time in [a,b) — the fold word overlay range (rangeIn dep).
  function wordRange(a: number,b: number){ return rangeIn(V.words,a,b); }

  // comp-time -> view-x (px in content space); -1 if t isn't in a playable segment
  function compToX(t: number){
    for(let i=0;i<V.segs.length;i++){ const s=V.segs[i],L=V.layout[i];
      if(s.playable&&t>=s.outStart!-1e-6&&t<=s.outEnd!+1e-6){
        const sp=Math.max(1e-6,s.outEnd!-s.outStart!); return L.x+(t-s.outStart!)/sp*L.w; } }
    return -1;
  }
  // view-x (content px) -> comp-time at nearest playable segment
  function xToComp(px: number){
    for(let i=0;i<V.layout.length;i++){ const L=V.layout[i],s=V.segs[i];
      if(px>=L.x&&px<L.x+L.w){ if(!s.playable) return s.outStart!==undefined?s.outStart:PB.headC;
        const sp=Math.max(1e-6,s.outEnd!-s.outStart!); return s.outStart!+(px-L.x)/Math.max(1,L.w)*sp; } }
    return PB.headC;
  }

  // compToX that never vanishes: a comp time inside removed material snaps to the nearest
  // playable boundary's x (the audition band + gutter grips render through this — an armed
  // range must stay visible even when an endpoint sits in a gap).
  function compToXClamped(t: number){
    const x=compToX(t); if(x>=0) return x;
    let bestX=-1, bestD=1e18;
    for(let i=0;i<V.segs.length;i++){ const s=V.segs[i]; if(!s.playable) continue; const L=V.layout[i];
      const dS=Math.abs(s.outStart!-t); if(dS<bestD){ bestD=dS; bestX=L.x; }
      const dE=Math.abs(s.outEnd!-t); if(dE<bestD){ bestD=dE; bestX=L.x+L.w; } }
    return bestX;
  }
  // Pick the playable segment containing comp-time t, biased AFTER a cut: a problem
  // time at a cut point sits exactly on a boundary (prev.outEnd == next.outStart),
  // and the audio the finding is about starts after the cut — so test t nudged
  // forward, against half-open spans [outStart, outEnd).
  function segAtBiasAfter(t: number){
    const te=t+0.005;
    for(let i=0;i<V.segs.length;i++){const s=V.segs[i]; if(s.playable&&te>=s.outStart!&&te<s.outEnd!)return i;}
    return -1;
  }
  // Post-edit reseats use this instead of unconditional centering: recentering moves EVERY
  // pixel on screen and costs the user their bearings, even when the seat was already in
  // view. If the target is comfortably visible, the viewport does not move at all; only an
  // off-screen (or edge-hugging) target scrolls, and then it centers. Explicit jumps
  // (lint rows, seek) keep their own centering — those are navigations, not edits.
  function ensureVisible(t: number){
    const W=A("#fold").clientWidth, px=compToX(t); if(px<0) return;
    const sx=px-V.scrollX; if(sx>=80&&sx<=W-80) return;
    V.scrollX=px-W/2; clampScroll();
  }
  function jumpTo(t: number){
    exec("aud.disarm");   // a goto/nav jump is a manual seek — back to the normal transport
    unfocusSrc();
    let idx=segAtBiasAfter(t);
    if(idx<0){ let best=1e18; for(let i=0;i<V.segs.length;i++){const s=V.segs[i]; if(!s.playable)continue; const dd=Math.abs(s.outStart!-t); if(dd<best){best=dd;idx=i;}} }
    if(idx>=0) V.sel=idx;
    PB.headC=asComp(t);
    const W=A("#fold").clientWidth, px=compToX(t); if(px>=0){ V.scrollX=px-W/2; clampScroll(); }
    draw(); drawSrc();
  }
  function setZoom(z: number){
    // Anchor the preset zoom on the time at the viewport CENTER. pxps rescales the whole
    // layout, so keeping the old pixel scrollX would show unrelated material — the view
    // "zooms and scrolls at once" (reported 2026-07-17). Wheel zoom anchors on the cursor;
    // the buttons have no cursor, so the center is the stable point. Same relayout→re-anchor
    // →clamp→draw order as the wheel handler; drawSrc keeps the follow-top source lane in step.
    const W=A("#fold").clientWidth; const centerPx=V.scrollX+W/2; const f=z/V.pxps;
    V.pxps=z; document.querySelectorAll<HTMLElement>(".zoom").forEach(x=>x.classList.toggle("on",+x.dataset.z! === z));
    relayout(); V.scrollX=centerPx*f-W/2; clampScroll(); draw(); drawSrc();
  }
  // footer readout: top-lane and source-lane horizontal zoom (source locks to top unless focused)
  function updateZoomLabel(){ const zv=A("#zoomval"); if(!zv)return; const src=PB.srcFocus?PB.srcPxps:V.pxps;
    zv.textContent="top "+Math.round(V.pxps)+" · src "+Math.round(src)+" px/s"; }
  // jump from the Problems table: zoom both timelines in + center on the problem
  /** Findings shorter than this get context + loop on a lint click (see jumpToProblem). */
  const SHORT_FINDING=1.0;
  function jumpToProblem(t: number,tEnd?: number,arm?: boolean,finding?: LintRowLike){
    const W=A("#fold").clientWidth;
    const hasRange = typeof tEnd==="number" && tEnd>t+0.02;
    // A lint click ARMS the audition band on the finding's comp span, exactly — the band is
    // the whole play region (a point finding widens to ±AUD_ROLL inside aud.arm). The fold
    // highlight renders from it (probRange merged away — docs/audition-design.md).
    // arm===false is a NAVIGATE-ONLY jump (revert pre-jumps): a manual seek — disarm instead.
    if(arm===false){ exec("aud.disarm"); PB.headC=asComp(Math.max(0,t)); }
    // A silence row is a GAP: played exactly it is nothing to hear. Widen it too, so the
    // band runs last word → gap → next word, and the loop brings the beat round again.
    else if(!hasRange||tEnd-t<SHORT_FINDING||finding?.rule==="tau-silence"){
      // A SHORT finding (a sliver, a seam, a point) can't be heard on its own: 30-150ms of
      // audio is over before the ear lands. Arm it with AUD_ROLL of context each side (the
      // exact span stays the bright core), park AT the band start so the first Space runs
      // lead-in → spot → tail, and loop — the spot comes round again until you pause.
      exec("aud.arm",{c0:t,c1:hasRange?tEnd:t,source:"lint",finding:finding,widen:true});
      PB.audLoop=true; }
    else { exec("aud.arm",{c0:t,c1:tEnd,source:"lint",finding:finding});
      // a real range is its own play region, exact; looping stays the user's call (l)
      PB.audLoop=false; }
    const ctr = hasRange ? (t+tEnd)/2 : t;        // center on the gap, not its start
    // fit the range to ~60% of the view (clamped); point issues keep the deep preset
    V.pxps = hasRange ? Math.max(12, Math.min(260, W*0.6/(tEnd-t))) : 260;
    document.querySelectorAll(".zoom").forEach(x=>x.classList.remove("on")); relayout();
    let idx=segAtBiasAfter(t);
    if(idx<0){ let best=1e18; for(let i=0;i<V.segs.length;i++){const s=V.segs[i]; if(!s.playable)continue; const dd=Math.abs(s.outStart!-t); if(dd<best){best=dd;idx=i;}} }
    if(idx>=0) V.sel=idx;
    // Head parking is aud.arm's job now (AT the band start, where the next Space plays) —
    // the selection/highlight (the armed band, V.sel, zoom+centering) stays ON the problem.
    const px=compToX(ctr); if(px>=0){ V.scrollX=px-W/2; clampScroll(); }
    draw();
    // source lane → focus + frame the matching source range (or zoom deep on a point)
    const s=V.segs[V.sel]; let srcT: number|null=null, srcEnd: number|null=null;
    if(s&&s.sourceStart!=null){ const map=(ct: number)=>Math.max(s.sourceStart!,Math.min(s.sourceEnd!,s.sourceStart!+(ct-s.outStart!)));
      srcT=(s.outStart!=null)?map(t):(s.sourceStart+s.sourceEnd!)/2;
      if(hasRange&&s.outStart!=null) srcEnd=map(tEnd); }
    // Stay comp-locked: the unfocused source lane pans/zooms with the top lane
    // (playheads vertically aligned), so the site is framed WITHOUT taking srcFocus —
    // taking it here routed Space onto the bottom track after every lint-row click,
    // and the post-apply keep-restore made that stick. (unfocusSrc clears probSrcRange,
    // so drop focus first, then arm the band.)
    unfocusSrc();
    PR.probSrcRange = (srcT!=null&&srcEnd!=null&&srcEnd>srcT+0.02) ? [asSeq(srcT),asSeq(srcEnd)] : null;  // band on the source lane too
    if(srcT!=null) PB.srcHead=asSeq(srcT);   // a later deliberate click-to-focus starts at the site (comp→source hop already applied via map())
    drawSrc();
  }
  let lastFoldBucket=-1;   // last fold zoom bucket seen by relayout (fixed-grid queue-flush guard)
  // One width rule for both the settled layout (relayout) and the live drag preview
  // (dragView) — extracted verbatim from relayout so the two can never disagree.
  function segWidth(s: (typeof V.segs)[number]): number {
    if(s.type==="kept"||s.type==="silence") return (s.outEnd!-s.outStart!)*V.pxps;
    if(V.collapse) return 0;                       // playback view: removed gaps vanish
    if(s.type==="visible-cut") return (s.sourceEnd!-s.sourceStart!)*V.pxps;
    if(s.type==="collapsed-skip") return Math.max(MARK_MIN/2, Math.min(MARK_MAX/2, MARK_SEC/2*V.pxps)); // ~2.5s conceptual (halved), scales with zoom
    return MARK_MIN; // source-change / jump: instantaneous, stay compact
  }
  function relayout(){
    // Fixed-grid tiles survive scroll AND same-bucket zoom, so only a genuine zoom-BUCKET change
    // strands the queued fetches (they were for the old bucket). A resize / scroll-driven relayout
    // keeps them — flushing there was the old viewport-key churn that caused the refetch storm.
    const fb=zoomBucket(V.pxps); if(fb!==lastFoldBucket){ clearFetchQueue(); lastFoldBucket=fb; }
    V.layout=[]; let x=0;
    for(const s of V.segs){
      const w=segWidth(s);
      V.layout.push({x,w}); x+=w;
    }
    V.totalPx=x;
    updateZoomLabel();
    // assigning canvas.width blanks the bitmap even when the value is unchanged — guard it,
    // or every relayout costs a visible white flash before draw() repaints
    const foldH=Math.max(FOLD_MIN,PF.foldH||FOLDH);   // the side resize strip sets PF.foldH
    const c=A("#fold"); const W=c.clientWidth, cw=Math.floor(W*DPR), ch=Math.floor(foldH*DPR);
    if(c.width!==cw||c.height!==ch){ c.width=cw; c.height=ch; c.style.height=foldH+"px"; }
    clampScroll(); draw();
  }
  // Keep scrollX inside the timeline. There used to be a range-input scrollbar mirrored here;
  // the overview strip replaced it (it shows position AND content, which a scrollbar cannot).
  function clampScroll(){ const W=A("#fold").clientWidth; V.scrollX=Math.max(0,Math.min(V.scrollX,Math.max(0,V.totalPx-W))); }

  // drawPending retired into IX.drawPending (store.state.interaction; initialState seeds false) — the rAF coalescing flag.
  function scheduleDraw(){ if(IX.drawPending)return; IX.drawPending=true; requestAnimationFrame(()=>{IX.drawPending=false;draw();}); }

  // ref = the segment's sourceId; threaded so each ref reads its OWN source audio
  // (combined sequence vs narration/overdub) and caches don't collide across refs.
  function refParam(ref: string | null | undefined){ return ref?("&ref="+ref):""; }
  // Visible slice of a clip in DEVICE px + the source sub-range it maps to. This is the
  // pixel-mapping half only (DPR lives HERE, never in a tile key): the tiled drawer takes
  // [ss0,ss1] (source time) + [vx0,vx0+w] (device px) and composes them from fixed-grid tiles.
  function visWin(s: SegLike,L: {x:number;w:number},W: number){ const X=(L.x-V.scrollX)*DPR, Wd=L.w*DPR;
    const vx0=Math.max(X,0), vx1=Math.min(X+Wd,W); if(vx1<=vx0||Wd<=0)return null;
    const span=s.sourceEnd!-s.sourceStart!;
    const ss0=s.sourceStart!+((vx0-X)/Wd)*span, ss1=s.sourceStart!+((vx1-X)/Wd)*span;
    return {vx0, w:vx1-vx0, ss0, ss1}; }

  // tile-key + query mode discriminator (peak vs rms envelope)
  function modeCh(): WaveMode{ return PF.rms?"r":"p"; }

  // ── Tiled stale-while-revalidate drawer (waveform-flash root fix) ────────────
  // Enqueue exactly one grid tile at the target bucket (deduped vs cache+in-flight in peaks.ts).
  function enqueueTile<K extends EditorTileKind>(kind: K,ref: string,track: string,bucket: number,ti: number,mode: TileMode<K>){
    const key=tileKey(kind,ref,track,bucket,ti,mode);
    const [ts,te]=tileSpan(ti,bucket), n=tileBins(bucket), mp=(mode==="r")?"&mode=rms":"";
    if(kind==="b"){
      enqueueFetch("/blendpeaks?s0="+ts+"&s1="+te+"&n="+n+refParam(ref)+mp, key, (p: unknown)=>{putTile("b",key,p);scheduleDraw();});
    } else if(kind==="S"){
      // Spectrogram tile for the expanded source lane. `mode` carries the band
      // count (see peaks.ts nearestTile) and `n` is the time-bin count, which is
      // capped server-side well below the waveform's — a column is smeared over
      // its analysis window, so finer bins buy compute and nothing else.
      const bands=+mode||128, nt=Math.min(n,1024);
      enqueueFetch("/spectro?s0="+ts+"&s1="+te+"&n="+nt+"&bands="+bands+"&track="+track+refParam(ref), key,
        (p: unknown)=>{putTile("S",key,p);drawSrc();}, true);
    } else if(kind==="s"||kind==="sr"){
      // "sr" = source RAW: same per-track peaks but &raw=1 (FILE PCM, taus skipped) so a
      // silenced/redacted span still returns audio. Keyed distinctly (prefix in tileKey),
      // and its s0/s1 are FILE-clock (the caller maps seq→raw first).
      const rawp=kind==="sr"?"&raw=1":"";
      enqueueFetch("/peaks?s0="+ts+"&s1="+te+"&n="+n+"&track="+track+refParam(ref)+mp+rawp, key, (p: unknown)=>{putTile(kind,key,p);drawSrc();});
    } else {
      enqueueFetch("/peaks?s0="+ts+"&s1="+te+"&n="+n+refParam(ref)+mp, key, (p: unknown)=>{putTile("p",key,p);scheduleDraw();});
    }
  }
  // ── Spectrogram painter ─────────────────────────────────────────────────────
  // Cells are dB bytes, so the palette lives HERE, not in the tile. Changing the
  // colour map or the contrast is a repaint from cache with zero refetch — the
  // whole reason the wire format is cells and not an image.
  //
  // The palette is applied to the byte RE-WINDOWED between a black point and a white
  // point, not to the byte itself. Cells span the full capture range (-78..-8 dBFS) and
  // speech only ever occupies the middle of it, so mapping that range straight onto a
  // map is why the first version read washed out: the loud parts never reached the top
  // and the bottom third was spent colouring air. Black at -65 dB and white at -19 dB
  // is where speech actually lives — same defaults as the chain page's dials, which is
  // where these were tuned by eye against a real gated take.
  //
  // inferno (black -> purple -> red -> orange -> yellow -> white) rather than cividis:
  // it spends real colour on that range instead of two hues. Still safe for red-green
  // colour blindness — it is strictly monotonic in LIGHTNESS, so the ordering is
  // carried by brightness and hue is only ever a bonus cue.
  const SPECTRO_LUT: Uint8Array = (()=>{
    const lut=new Uint8Array(256*3);
    const stops=[[0,0,4],[11,7,45],[40,11,84],[76,17,108],[111,26,110],[147,38,103],
      [181,54,85],[212,80,58],[236,113,26],[250,159,12],[251,192,40],[252,255,164]];
    const lo=48, hi=215; // bytes; byte 0 is -78 dBFS and byte 255 is -8, 0.27 dB apart
    for(let i=0;i<256;i++){
      const u=Math.max(0,Math.min(1,(i-lo)/(hi-lo)));
      const t=u*(stops.length-1), j=Math.min(stops.length-2,Math.floor(t)), f=t-j;
      for(let c=0;c<3;c++) lut[i*3+c]=stops[j][c]+(stops[j+1][c]-stops[j][c])*f;
    }
    return lut;
  })();
  // One reusable scratch canvas: the cells are painted into ImageData at native
  // cell resolution and then stretched by drawImage, so the browser does the
  // scaling and we never allocate per tile.
  let spectroScratch: HTMLCanvasElement | null = null;
  function drawSpectroSlice(ctx: CanvasRenderingContext2D,cells: Uint8Array,bands: number,b0: number,b1: number,x: number,w: number,y0: number,h: number){
    const t0=Math.max(0,Math.floor(b0)), t1=Math.max(t0+1,Math.ceil(b1));
    const cols=t1-t0; if(cols<=0||w<=0||h<=0||bands<=0)return;
    if(!spectroScratch) spectroScratch=document.createElement("canvas");
    const sc=spectroScratch;
    if(sc.width<cols||sc.height<bands){ sc.width=Math.max(sc.width,cols); sc.height=Math.max(sc.height,bands); }
    const sctx=sc.getContext("2d"); if(!sctx)return;
    const img=sctx.createImageData(cols,bands);
    const d=img.data;
    for(let t=0;t<cols;t++){
      const src=(t0+t)*bands;
      for(let b=0;b<bands;b++){
        const v=cells[src+b]|0;
        // b=0 is the LOWEST band; canvas y grows downward, so flip — spectrograms
        // read low-frequency-at-the-bottom.
        const o=(((bands-1-b)*cols)+t)*4;
        d[o]=SPECTRO_LUT[v*3]; d[o+1]=SPECTRO_LUT[v*3+1]; d[o+2]=SPECTRO_LUT[v*3+2]; d[o+3]=255;
      }
    }
    sctx.putImageData(img,0,0);
    // Sub-slice of the scratch: the tile may only be partly visible at a viewport edge.
    ctx.imageSmoothingEnabled=false;
    ctx.drawImage(sc,0,0,cols,bands,x,y0,w,h);
  }
  // Draw bins[b0..b1] (bucket-space bin indices, may be fractional) across device px [x,x+w].
  // b0/b1 are computed against the tile's OWN bin count, so a nearest-bucket fallback (coarser
  // or finer bins) auto-scales — each bin gets w/(b1-b0) px, no viewport-shaped rebin needed.
  function drawWaveSlice(ctx: CanvasRenderingContext2D,peaks: PeakBin[],b0: number,b1: number,x: number,w: number,y0: number,h: number,col: string,g?: number){
    g=g||1; const mid=y0+h/2, denom=b1-b0; if(denom<=0)return; const ppb=w/denom;
    const i0=Math.max(0,Math.floor(b0)), i1=Math.min(peaks.length,Math.ceil(b1)); ctx.fillStyle=col;
    for(let i=i0;i<i1;i++){ const lo=Math.max(-1,peaks[i][0]*g),hi=Math.min(1,peaks[i][1]*g);
      const yhi=mid-hi*h*0.46, ylo=mid-lo*h*0.46;
      ctx.fillRect(x+(i-b0)*ppb, yhi, Math.max(1,ppb), Math.max(1,ylo-yhi)); }
  }
  function drawWaveBlendSlice(ctx: CanvasRenderingContext2D,data: BlendBin[],b0: number,b1: number,x: number,w: number,y0: number,h: number,g?: number){
    g=g||1; const mid=y0+h/2, denom=b1-b0; if(denom<=0)return; const ppb=w/denom;
    const i0=Math.max(0,Math.floor(b0)), i1=Math.min(data.length,Math.ceil(b1));
    for(let i=i0;i<i1;i++){ const lo=Math.max(-1,data[i][0]*g),hi=Math.min(1,data[i][1]*g);
      const yhi=mid-hi*h*0.46, ylo=mid-lo*h*0.46;
      ctx.fillStyle=blendCol(data[i][2]||[1]);
      ctx.fillRect(x+(i-b0)*ppb, yhi, Math.max(1,ppb), Math.max(1,ylo-yhi)); }
  }
  // Compose source range [srcT0,srcT1] into device px [x,x+w] from fixed-grid tiles at `bucket`.
  // Per tile: target-bucket cached → blit its slice; else draw the nearest cached bucket's slice
  // (SWR — never blank) AND enqueue the target-bucket fetch; truly-never-seen tiles fall through
  // to the already-painted background. Partial coverage draws tile-by-tile.
  // Spectro tiles carry their BAND COUNT in the key's mode field, so a lane resize mints new
  // keys rather than mixing row counts inside one cached tile (peaks.ts nearestTile relies on
  // this too); every other kind carries the peak/rms mode.
  // srcT0/srcT1 are on the kind's clock (peaks.ts TileShapes): the clip's own for p/b, the
  // ref's for s/S, the mic file's for sr.
  function drawTiled(ctx: CanvasRenderingContext2D,kind: EditorTileKind,ref: string,track: string,srcT0: number,srcT1: number,x: number,w: number,bucket: number,y0: number,h: number,col: string | null,gain: number,bands?: number){
    const span=srcT1-srcT0; if(span<=0||w<=0)return; const nbands=bands??128;
    const tsec=tileSec(bucket);
    const ti0=Math.floor(srcT0/tsec), ti1=Math.floor((srcT1-1e-9)/tsec);
    for(let ti=ti0;ti<=ti1;ti++){
      const [ts,te]=tileSpan(ti,bucket);
      const a0=Math.max(srcT0,ts), a1=Math.min(srcT1,te); if(a1<=a0)continue;
      const px0=x+(a0-srcT0)/span*w, px1=x+(a1-srcT0)/span*w;
      // The span the BINS cover, which is the target tile's only when the target tile is the
      // one we got. A fallback tile is coarser (peaks.ts nearestTile), so it is wider and
      // starts earlier — slicing it against the target's span would draw the right waveform at
      // the wrong offset, which looks plausible and is wrong.
      // A spectro tile is a flat timeBins*bands array, so its time-bin count is length/bands —
      // using the raw length would slice it as if every cell were a column.
      if(kind==="S"){ const t=tileOrNearest("S",ref,track,bucket,ti,nbands); if(!t)continue;
        const nb=Math.floor(t.bins.length/nbands); if(!nb)continue;
        drawSpectroSlice(ctx,t.bins,nbands,(a0-t.bs)/t.bsec*nb,(a1-t.bs)/t.bsec*nb,px0,px1-px0,y0,h); }
      else if(kind==="b"){ const t=tileOrNearest("b",ref,track,bucket,ti,modeCh()); if(!t)continue;
        const nb=t.bins.length; if(!nb)continue;
        drawWaveBlendSlice(ctx,t.bins,(a0-t.bs)/t.bsec*nb,(a1-t.bs)/t.bsec*nb,px0,px1-px0,y0,h,gain); }
      else { const t=tileOrNearest(kind,ref,track,bucket,ti,modeCh()); if(!t)continue;
        const nb=t.bins.length; if(!nb)continue;
        drawWaveSlice(ctx,t.bins,(a0-t.bs)/t.bsec*nb,(a1-t.bs)/t.bsec*nb,px0,px1-px0,y0,h,col!,gain); }   // col is null only on the blend and spectro paths
    }
  }
  // One grid tile's bins and the [bs,bs+bsec] span they cover: the target-bucket tile if cached,
  // else (after enqueueing the target) the nearest coarser cached one, else null.
  function tileOrNearest<K extends EditorTileKind>(kind: K,ref: string,track: string,bucket: number,ti: number,mode: TileMode<K>){
    const bins=getTile(kind,tileKey(kind,ref,track,bucket,ti,mode));
    if(bins!==undefined){ const bsec=tileSec(bucket); return {bins,bs:ti*bsec,bsec}; }
    enqueueTile(kind,ref,track,bucket,ti,mode);   // fetch the RIGHT bucket
    const near=nearestTile(kind,ref,track,mode,ti,bucket); if(!near)return null;
    const bsec=tileSec(near.bucket); return {bins:near.bins,bs:near.tileIndex*bsec,bsec};
  }
  // Peak amplitude over the tiles covering [srcT0,srcT1] (nearest cached bucket if the target
  // misses) — feeds the per-window autoscale gain without a viewport-shaped cache read.
  function tilesPeak(kind: WaveTileKind,ref: string,track: string,srcT0: number,srcT1: number,bucket: number){
    if(srcT1<=srcT0)return 0; const mode=modeCh(); let pk=0;
    const tsec=tileSec(bucket);
    const ti0=Math.floor(srcT0/tsec), ti1=Math.floor((srcT1-1e-9)/tsec);
    for(let ti=ti0;ti<=ti1;ti++){ const near=nearestTile(kind,ref,track,mode,ti,bucket); if(!near)continue;
      // Scan only the bins OVERLAPPING the query. A fallback tile can be many buckets coarser
      // and so cover far more than [srcT0,srcT1]; scanning it whole would let a loud passage
      // outside the window set the autoscale gain and squash the waveform you asked about.
      // (Harmless while every tile was 2.0s and a fallback covered the same 2.0s.)
      const arr=near.bins; const nb=arr.length; if(!nb)continue;
      const bsec=tileSec(near.bucket), bs=near.tileIndex*bsec;
      const j0=Math.max(0,Math.floor((Math.max(srcT0,bs)-bs)/bsec*nb));
      const j1=Math.min(nb,Math.ceil((Math.min(srcT1,bs+bsec)-bs)/bsec*nb));
      for(let j=j0;j<j1;j++){ const a=Math.max(Math.abs(arr[j][0]),Math.abs(arr[j][1])); if(a>pk)pk=a; } }
    return pk;
  }

  // ── live trim-drag preview ────────────────────────────────────────────────
  // While a trim drag is locked, draw() renders through an ADJUSTED view: the dragged
  // clip's span follows previewSrc (so restored words/waveform appear inside it as it
  // grows, and trimmed material leaves as it shrinks), the adjacent removed band gives
  // up / absorbs the same span, and the layout is rebuilt with the shared segWidth rule
  // (so downstream clips shift live when the totals change). ONLY drawing sees this
  // view — every mouse mapping (xToSrc, edge hit-testing, winDragMove) stays on the
  // settled V.segs/V.layout, which keeps the cursor→time mapping stable mid-drag
  // (a live-updating mapping would feed back into itself and make the drag squirm).
  function dragView(): { segs: typeof V.segs; layout: typeof V.layout; scrollX: number } | null {
    const d=IX.drag; if(!d||!d.locked) return null;
    const s=V.segs[d.segIdx];
    if(!s||s.sourceStart==null||s.sourceEnd==null||s.outStart==null||s.outEnd==null) return null;
    const prev=d.previewSrc;
    const segs=V.segs.slice();
    // kept clips can play sped (silence speedups) — convert the source-time delta to
    // output width through the clip's own ratio so the preview width is honest.
    const spd=Math.max(1e-9,(s.sourceEnd-s.sourceStart)/Math.max(1e-9,s.outEnd-s.outStart));
    const si={...s};
    if(d.edge==="end"){ si.sourceEnd=prev; si.outEnd=s.outStart+(prev-s.sourceStart)/spd; }
    else { si.sourceStart=prev; si.outStart=s.outEnd-(s.sourceEnd-prev)/spd; }
    segs[d.segIdx]=si;
    // the neighbouring removed band trades the same span (shrinks on restore, grows on
    // trim-in); with no band (collapse mode / kept neighbour) the material just leaves.
    const gj=outwardGapIdx(d.segIdx,d.edge);
    if(gj!=null){ const g=V.segs[gj]; const gi={...g};
      if(d.edge==="end") gi.sourceStart=Math.min(prev,g.sourceEnd!);
      else gi.sourceEnd=Math.max(prev,g.sourceStart!);
      gi.duration=Math.max(0,gi.sourceEnd!-gi.sourceStart!);
      segs[gj]=gi; }
    const layout: typeof V.layout=[]; let x=0;
    for(const sg of segs){ const w=segWidth(sg); layout.push({x,w}); x+=w; }
    // START-edge drags anchor the clip's RIGHT edge: growth reveals earlier audio to the
    // LEFT (the edge under the cursor is the one that moves), instead of sliding the clip
    // and everything downstream rightward. Achieved by shifting the preview's scroll by
    // however much the right edge would have moved; end-edge drags need no shift (their
    // left edge is already the anchor).
    let scrollX=V.scrollX;
    if(d.edge==="start"){
      scrollX+=(layout[d.segIdx].x+layout[d.segIdx].w)-(V.layout[d.segIdx].x+V.layout[d.segIdx].w);
    }
    return {segs,layout,scrollX};
  }
  function draw(){
    const pv=dragView();
    if(!pv){ drawBody(); return; }
    const segs0=V.segs, lay0=V.layout, scr0=V.scrollX;
    V.segs=pv.segs; V.layout=pv.layout; V.scrollX=pv.scrollX;
    try{ drawBody(); } finally { V.segs=segs0; V.layout=lay0; V.scrollX=scr0; }
  }
  function drawBody(){
    pickDel=null;   // re-stashed below only if the picked clip is on screen
    const c=A("#fold"); if(!c.width) return; const ctx=c.getContext("2d"); const W=c.width,H=c.height;
    ctx.clearRect(0,0,W,H);
    ctx.fillStyle="#10131a"; ctx.fillRect(0,0,W,RB);
    // autoscale to loudest visible peak (per-window) — from the covering tiles
    let pk=0; const foldBucket=zoomBucket(V.pxps);
    for(let i=0;i<V.segs.length;i++){ const s=V.segs[i],L=V.layout[i];
      if(s.type!=="kept"&&s.type!=="visible-cut")continue; const v=visWin(s,L,W); if(!v)continue;
      const p=tilesPeak(s.type==="kept"?"b":"p",s.sourceId||"","",v.ss0,v.ss1,foldBucket); if(p>pk)pk=p; }
    const gain=pk>0?Math.min(1/pk,8):1;
    for(let i=0;i<V.segs.length;i++){
      const s=V.segs[i],L=V.layout[i]; const X=(L.x-V.scrollX)*DPR,Wd=L.w*DPR; if(X+Wd<0||X>W)continue;
      if(s.type==="silence"){
        ctx.fillStyle="#2a2014"; ctx.fillRect(X,RB,Math.max(3,Wd),H-RB-4);
        ctx.fillStyle=COL.silence; ctx.fillRect(X,(H+RB)/2-1,Math.max(3,Wd),3);
        if(Wd>44){ctx.fillStyle=COL.silence;ctx.font="15px sans-serif";ctx.textAlign="center";ctx.fillText("silence",X+Wd/2,RB+20);ctx.textAlign="left";}
      } else if(s.type==="kept"||s.type==="visible-cut"){
        const v=visWin(s,L,W);   // maps the visible source slice → device px; tiles fill it
        if(s.type==="kept"){
          if(v) drawTiled(ctx,"b",s.sourceId||"","",v.ss0,v.ss1,v.vx0,v.w,foldBucket,RB+6,H-RB-16,null,gain);
        } else {
          ctx.fillStyle="#15171d"; ctx.fillRect(X,RB,Wd,H-RB-4);
          if(v) drawTiled(ctx,"p",s.sourceId||"","",v.ss0,v.ss1,v.vx0,v.w,foldBucket,RB+6,H-RB-16,COL.cut,gain);
        }
        // words on the wave (comp.formattedWords are in SOURCE time; kept clips play 1:1,
        // and the wave is drawn across sourceStart..sourceEnd, so map by source coords)
        if(s.type==="kept" && LON("f_wordlines") && V.pxps>=WORD_MIN_PXPS && V.words.length){
          const [lo,hi]=wordRange(s.sourceStart!,s.sourceEnd!); const sp=Math.max(1e-6,s.sourceEnd!-s.sourceStart!);
          ctx.strokeStyle="rgba(255,255,255,0.16)"; ctx.lineWidth=1;
          for(let wi=lo;wi<hi;wi++){ const wx=X+(V.words[wi].t-s.sourceStart!)/sp*Wd; ctx.beginPath(); ctx.moveTo(wx,RB+4); ctx.lineTo(wx,H-28); ctx.stroke(); }
        }
        // pre-snap edit boundaries: where this clip's first/last kept word actually
        // ends in the alignment. The clip edge (X / X+Wd) is the snapped position;
        // the shaded band between them is exactly what snap/carry added (or, if the
        // raw mark sits outside the clip, what SNAP_SLACK trimmed inward).
        if(LON("f_raw") && s.type==="kept" && (s.rawStart!=null||s.rawEnd!=null)){
          const sp=Math.max(1e-6,s.sourceEnd!-s.sourceStart!);
          const mark=(srcT: number,isStart: boolean)=>{ const mx=X+(srcT-s.sourceStart!)/sp*Wd; const edge=isStart?X:X+Wd;
            ctx.fillStyle="rgba(255,92,240,0.16)"; ctx.fillRect(Math.min(edge,mx),RB,Math.abs(mx-edge),H-RB-4);
            ctx.strokeStyle=RAWCOL; ctx.lineWidth=2; ctx.beginPath(); ctx.moveTo(mx,RB); ctx.lineTo(mx,H-4); ctx.stroke();
            ctx.fillStyle=RAWCOL; ctx.beginPath(); ctx.moveTo(mx,RB); ctx.lineTo(mx+(isStart?6:-6),RB); ctx.lineTo(mx,RB+7); ctx.fill(); };
          if(s.rawStart!=null) mark(s.rawStart,true);
          if(s.rawEnd!=null) mark(s.rawEnd,false);
        }
        // Label layers on the fold lane — the COMBINED labeling (both tracks rolled up:
        // word union, silence intersection), mapped by source coords (kept clips play
        // 1:1) and clipped to this clip's window. So both speakers' words roll up, and
        // silence shows only where both are quiet. Text stays off (f_words owns it).
        if(s.type==="kept" && V.pxps>=WORD_MIN_PXPS){
          const td=getLabels("combined",s.sourceId);   // THIS clip's sequence only (server scopes ?ref= when there are several)
          if(td&&td.labels){ const sp=Math.max(1e-6,s.sourceEnd!-s.sourceStart!);
            drawLabels(ctx,"fold",td.labels,
              (t: number)=>X+(t-s.sourceStart!)/sp*Wd,
              (a: number,b: number)=>b>=s.sourceStart!&&a<=s.sourceEnd!,
              RB+6,H-30,false);
          }
        }
        // NOT gated on s.text. A clip's stored tau text is SUBTRACTIVE-ONLY (carveText in
        // lib/store/apply-edits.ts never re-adds words when a clip grows), so a clip that
        // was once trimmed to nothing keeps an empty stored text however far you reopen it.
        // V.words is now recomputed correctly for that span — see formattedWordsForComposition
        // — so the stale text must not decide whether the overlay draws at all.
        if(LON("f_words") && s.type==="kept" && Wd>50){
          ctx.save(); ctx.beginPath(); ctx.rect(X+2,RB,Wd-4,H-RB); ctx.clip();
          ctx.fillStyle="rgba(10,13,17,0.7)"; ctx.fillRect(X+2,H-26,Wd-4,22);
          ctx.font="20px -apple-system,sans-serif"; ctx.textAlign="left"; ctx.textBaseline="alphabetic";
          const sp=Math.max(1e-6,s.sourceEnd!-s.sourceStart!);
          const [lo,hi]=V.words.length?wordRange(s.sourceStart!,s.sourceEnd!):[0,0];
          if(V.pxps>=WORD_MIN_PXPS && hi>lo){
            // each word under the part of the wave where it's said (anchored at its
            // alignment START time — left edge of the word, same mark as the boundary tick)
            ctx.fillStyle="#aeb6c4"; let lastWX=-1e9;
            for(let wi=lo;wi<hi;wi++){ const wx=X+(V.words[wi].t-s.sourceStart!)/sp*Wd; if(wx<lastWX+6) continue; const t=V.words[wi].w||"";
              ctx.fillText(t, wx+2, H-9); lastWX=wx+ctx.measureText(t).width+2; }
          } else if(s.text){
            ctx.fillStyle="#aeb6c4"; ctx.fillText(s.text, X+6, H-9);   // zoomed out: whole-clip blob
          }
          ctx.restore();
        }
      } else {
        ctx.fillStyle = s.type==="source-change"?"#2a2350":"#1b1f29"; ctx.fillRect(X,RB+4,Wd,H-RB-12);
        ctx.strokeStyle = s.type==="source-change"?"#7c5cff":"#3a3f4b"; ctx.lineWidth=2;
        if(s.type==="collapsed-skip") ctx.setLineDash([7,5]); ctx.strokeRect(X+1,RB+4,Wd-2,H-RB-12); ctx.setLineDash([]);
        ctx.fillStyle="#aab"; ctx.font="18px sans-serif"; ctx.textAlign="center";
        const lab = s.type==="collapsed-skip"?("⋯ "+fmtDur(s.duration!)+" ⋯"):s.type==="source-change"?(s.toName||"source change"):"↩ jump";
        ctx.fillText(lab, X+Wd/2, H/2); ctx.textAlign="left";
      }
      if(EDIT&&isSped(s)){   // badge at the clip's visible left; the hover says why (SPED_WHY)
        const x0=Math.max(X,0)+8, room=Math.min(X+Wd,W)-x0-8; ctx.font="600 15px sans-serif"; ctx.textAlign="left";
        const t=["⏩ "+s.speed!.toFixed(2).replace(/\.?0+$/,"")+"× · not editable here","⏩"].find(t=>ctx.measureText(t).width+14<=room);
        if(t){ ctx.fillStyle="#132030"; ctx.fillRect(x0,RB+6,ctx.measureText(t).width+14,24); ctx.fillStyle="#8fc7ff"; ctx.fillText(t,x0+7,RB+23); } }
      if(i===V.sel){ ctx.strokeStyle="#7c5cff"; ctx.lineWidth=3; ctx.strokeRect(X+1,RB,Math.max(4,Wd-2),H-RB-6); }
      // the PICKED clip (clicked, not just under the playhead): an orange bar across its top +
      // a corner ✕, the same circle-✕ the source lane's removed bands use. ⌫ does the same.
      // A bar, not an outline: an outline sat on the clip's sides and hid the trim handles.
      if(EDIT&&V.pick&&s.type==="kept"&&s.tauId===V.pick){
        ctx.fillStyle="#ff9628"; ctx.fillRect(X+10,RB+3,Math.max(4,Wd-20),5);
        if(Wd>40){ const cx=X+Wd-18, cy=RB+18, r=11;
          ctx.fillStyle="rgba(20,24,31,0.92)"; ctx.beginPath(); ctx.arc(cx,cy,r,0,Math.PI*2); ctx.fill();
          ctx.strokeStyle="#ff9628"; ctx.lineWidth=1.5; ctx.stroke();
          ctx.strokeStyle="#ffb24e"; ctx.lineWidth=2; const dd=4.5;
          ctx.beginPath(); ctx.moveTo(cx-dd,cy-dd); ctx.lineTo(cx+dd,cy+dd); ctx.moveTo(cx+dd,cy-dd); ctx.lineTo(cx-dd,cy+dd); ctx.stroke();
          pickDel={x:cx,y:cy,r:r+4,tauId:s.tauId}; }
      }
    }
    // time ruler — regular comp-time ticks (output time), positioned via compToX so they
    // land at the right x even though the folded lane isn't linear in time across cuts.
    { const Wcss=W/DPR; let vt0=xToComp(V.scrollX), vt1=xToComp(V.scrollX+Wcss); if(vt1<vt0){const t=vt0;vt0=vt1;vt1=t;}
      const step=niceStep(96/Math.max(1,V.pxps));
      ctx.font="22px sans-serif"; ctx.textAlign="left"; ctx.textBaseline="alphabetic";
      for(let t=Math.ceil(vt0/step)*step; t<=vt1+step; t+=step){
        const cx=compToX(t); if(cx<0) continue; const X=(cx-V.scrollX)*DPR; if(X<-2||X>W) continue;
        ctx.strokeStyle="rgba(140,147,163,0.14)"; ctx.lineWidth=1; ctx.beginPath(); ctx.moveTo(X,RB); ctx.lineTo(X,H-4); ctx.stroke();
        ctx.strokeStyle="#4a5160"; ctx.beginPath(); ctx.moveTo(X,RB-12); ctx.lineTo(X,RB); ctx.stroke();
        ctx.fillStyle="#aeb6c4"; ctx.fillText(fmtR(t), X+4, RB-13); }
    }
    // armed audition range band (lint span / manual gutter drag / post-edit splice) — the
    // old probRange highlight, now rendered from the ONE range the transport bounds playback
    // to (docs/audition-design.md). The gutter strip + edge grips at the top are the manual
    // drag surface (audition-only — it never edits). Endpoints render through the CLAMPED
    // mapping: compToX is -1 inside removed material, and vanishing the whole band because
    // one edge landed in a gap would hide an armed range that still bounds playback.
    if(PB.audRange){ const ax=compToXClamped(PB.audRange[0]), bx=compToXClamped(PB.audRange[1]);
      if(ax>=0&&bx>=0){ const x0=(ax-V.scrollX)*DPR, x1=(bx-V.scrollX)*DPR;
        ctx.fillStyle="rgba(255,210,78,0.13)"; ctx.fillRect(x0,RB,Math.max(2,x1-x0),H-RB-4);
        ctx.strokeStyle="rgba(255,210,78,0.55)"; ctx.lineWidth=1.5; ctx.setLineDash([5,4]);
        ctx.strokeRect(x0,RB,Math.max(2,x1-x0),H-RB-4); ctx.setLineDash([]);
        ctx.fillStyle="rgba(255,210,78,0.35)"; ctx.fillRect(x0,RB-8,Math.max(2,x1-x0),6);   // gutter strip
        ctx.fillStyle="#ffd24e"; for(const gx of [x0,x1]) ctx.fillRect(gx-2,OVERB+MARKB,4,RB-OVERB-MARKB-2);  // edge grips — the gutter's own band, below overview + markers
        // bright CORE = the producer's exact span when widenPoint grew the band (a <50ms
        // low-conf filler tile, a post-Remove splice point) — the word/splice stays visible
        // inside the listenable band instead of dissolving into "the whole range".
        if(PB.audCoreC){ const cax=compToXClamped(PB.audCoreC[0]), cbx=compToXClamped(PB.audCoreC[1]);
          if(cax>=0&&cbx>=0){ const cx0=(cax-V.scrollX)*DPR, cx1=(cbx-V.scrollX)*DPR;
            ctx.fillStyle="rgba(255,210,78,0.40)"; ctx.fillRect(cx0,RB,Math.max(3,cx1-cx0),H-RB-4); } }
        if(PB.audLoop){ ctx.font="18px sans-serif"; ctx.textAlign="left"; ctx.fillText("⟳",Math.max(x0,x1)+8,RB-14); } } }
    // ── lint marker lane ──────────────────────────────────────────────────────────
    // One POINT per visible finding. Deliberately not spans: the armed audition band and the
    // marquee already own extent, and a third range concept competing with them would make
    // all three harder to read. A marker says "something is here"; clicking it arms the band,
    // which is what then shows how far it reaches.
    //
    // Severity reads as SHAPE (a capped stalk for an error, a plain stalk for a suspicion),
    // never as hue alone. Colour is a redundant hint only.
    //
    // Density: at 59 minutes zoomed out, findings land many-per-pixel-column. They are bucketed
    // by column and the bucket draws once, with a count above it past two — so the lane stays
    // legible instead of turning into a solid bar, and the panel's own chips remain the way to
    // narrow what is shown (PR.markers IS the filtered set).
    if(LON("f_lints")&&PR.markers.length){
      const COLW=7;   // device px per bucket — a comfortable click target at any zoom
      const buckets=new Map<number,{n:number;err:boolean;nav:number;x:number;label:string}>();
      for(const m of PR.markers){
        const cx=compToXClamped(m.t); if(cx<0) continue;
        const X=(cx-V.scrollX)*DPR; if(X<-COLW||X>W+COLW) continue;
        const k=Math.round(X/COLW);
        const b=buckets.get(k);
        if(b){ b.n++; b.err=b.err||m.err; if(b.label!==m.label) b.label="mixed"; }
        else buckets.set(k,{n:1,err:m.err,nav:m.nav,x:X,label:m.label});
      }
      markHits.length=0;
      ctx.textBaseline="alphabetic";
      const BOT=MARKTOP+MARKB-5;
      // left-to-right, so each flag knows how much room it has before the next one and can
      // drop its label rather than overprint. The TICK always draws — position is never
      // sacrificed for a name; only the name is.
      const bs=[...buckets.values()].sort((a,b)=>a.x-b.x);
      ctx.font="bold 18px sans-serif";
      for(let bi=0;bi<bs.length;bi++){
        const b=bs[bi];
        markHits.push({x:b.x,nav:b.nav});
        const top=MARKTOP+(b.err?4:11);
        ctx.strokeStyle=b.err?"#ff8f6b":"#8fb6ff"; ctx.lineWidth=3;
        ctx.beginPath(); ctx.moveTo(b.x,top); ctx.lineTo(b.x,BOT); ctx.stroke();
        if(b.err){ ctx.fillStyle="#ff8f6b"; ctx.fillRect(b.x-5,top,10,4); }   // cap = error, by shape
        const txt=(b.n>1?b.n+" ":"")+b.label;
        const room=(bi+1<bs.length?bs[bi+1].x:W+1e9)-b.x-6;
        const tw=ctx.measureText(txt).width;
        if(tw<=room){ ctx.textAlign="left"; ctx.fillStyle=b.err?"#ffb9a1":"#b9cdf2"; ctx.fillText(txt,b.x+5,BOT-1); }
        else if(b.n>1){ ctx.textAlign="center"; ctx.fillStyle="#dfe4ee"; ctx.fillText(String(b.n),b.x,top-3); }
      }
      ctx.textAlign="left";
      // the cursor's own finding, marked so the lane says where you are in the walk
      const cur=PR.probIdx>=0?PR.markers.find(m=>m.nav===PR.probIdx):null;
      if(cur){ const cx=compToXClamped(cur.t);
        if(cx>=0){ const X=(cx-V.scrollX)*DPR;
          ctx.fillStyle="#ffd24e"; ctx.beginPath(); ctx.moveTo(X,BOT+6); ctx.lineTo(X-12,BOT-10); ctx.lineTo(X+12,BOT-10); ctx.closePath(); ctx.fill();
          ctx.strokeStyle="#1a1408"; ctx.lineWidth=2; ctx.stroke(); } }

      // ── whole-episode overview ────────────────────────────────────────────────
      // Absolute mapping through the fold's OWN content space (compToX / V.totalPx), not
      // linear comp time, so a tick sits at the same relative place the scrolled lane would
      // put it. Unscrolled by construction: this strip is the entire episode, always.
      if(V.totalPx>0){
        ctx.fillStyle="#0c0f15"; ctx.fillRect(0,0,W,OVERB);
        const seen=new Set<number>();
        for(const m of PR.markers){
          const cx=compToXClamped(m.t); if(cx<0) continue;
          const X=Math.round(cx/V.totalPx*W);
          if(seen.has(X)) continue; seen.add(X);   // one tick per column — density, not overplot
          ctx.fillStyle=m.err?"#ff8f6b":"#8fb6ff"; ctx.fillRect(X,3,2,OVERB-6);
        }
        // the current viewport, as a window you can click to move
        const Wcss=W/DPR;
        const vx0=Math.round(V.scrollX/V.totalPx*W), vx1=Math.round((V.scrollX+Wcss)/V.totalPx*W);
        ctx.strokeStyle="rgba(255,255,255,0.75)"; ctx.lineWidth=2;
        ctx.strokeRect(vx0+1,1,Math.max(3,vx1-vx0-2),OVERB-2);
        ctx.fillStyle="rgba(255,255,255,0.10)"; ctx.fillRect(vx0,0,Math.max(3,vx1-vx0),OVERB);
      }
    } else markHits.length=0;
    // playhead
    const pcx=compToX(PB.headC);
    if(pcx>=0){ const phx=(pcx-V.scrollX)*DPR; if(phx>=0&&phx<=W){
      ctx.strokeStyle="#ff5252"; ctx.lineWidth=2; ctx.beginPath(); ctx.moveTo(phx,0); ctx.lineTo(phx,H); ctx.stroke();
      ctx.fillStyle="#ff5252"; ctx.beginPath(); ctx.moveTo(phx-5,0); ctx.lineTo(phx+5,0); ctx.lineTo(phx,8); ctx.fill(); } }
    // word-marks hidden notice (the "how do we show that" at low zoom)
    if(V.pxps<WORD_MIN_PXPS && V.words.length){ ctx.fillStyle="#6b7384"; ctx.font="15px sans-serif"; ctx.textAlign="right"; ctx.fillText("words hidden — zoom in", W-8, RB-9); ctx.textAlign="left"; }
    drawEditOverlay(ctx,W,H);
  }

  // per-track source peaks (one mic) draw through the same fixed-grid tiles (prefix "s", track=i).
  // labeling (the labeled file) — fetched ONCE per key, cached, redraw on arrival.
  // /labels lifts the source-time labeling up to the sequence/peaks frame so it aligns
  // with the lane. key = a track index (per-track, for the source lane) or "combined"
  // (both tracks rolled up — word union, silence INTERSECTION — for the fold lane).
  // Open-vocab labels: {kind,w,start,end}.
  const labelsCache: Record<string, LabelsReply>={}, labelsInflight=new Set<string>();
  function getLabels(key: string | number,ref?: string | null): LabelsReply | null{ const ck=key+"_"+(ref||"");
    const hit=labelsCache[ck]; if(hit) return hit;
    if(labelsInflight.has(ck)) return null; labelsInflight.add(ck);
    const q=key==="combined" ? "/labels?combined=1" : "/labels?track="+key;
    fetch(u(q+"&s0=0&s1=1e9"+refParam(ref))).then(r=>r.json())
      .then((d: LabelsReply)=>{ labelsCache[ck]=d; labelsInflight.delete(ck); draw(); drawSrc(); })
      .catch(()=>{ labelsInflight.delete(ck); });
    return null;
  }
  // Draw the open-vocab labeling for one lane/band. xOf maps sequence-time->px; vis gates
  // the window; each label is a single span [start,end] (not fence posts), so we gate on
  // the per-(lane,kind) toggle, fill the span, tick both edges (the cut points), and draw
  // word text only when the caller asks AND the label carries it.
  function drawLabels(ctx: CanvasRenderingContext2D,lane: string,labels: SeqLabel[],xOf: (t:number)=>number,vis: (a:number,b:number)=>boolean,y0: number,y1: number,showText: boolean){
    ctx.textAlign="center"; ctx.textBaseline="alphabetic";
    for(const t of labels){ if(!vis(t.start,t.end)) continue;
      if(!LON(labelKey(lane,t.kind))) continue;
      const c=labelColour(t.kind), xa=xOf(t.start), xb=xOf(t.end);
      ctx.fillStyle=c.fill; ctx.fillRect(Math.min(xa,xb),y0,Math.max(1,Math.abs(xb-xa)),y1-y0);
      ctx.strokeStyle=c.line; ctx.lineWidth=2;
      ctx.beginPath(); ctx.moveTo(xa,y0); ctx.lineTo(xa,y1); ctx.moveTo(xb,y0); ctx.lineTo(xb,y1); ctx.stroke();
      if(showText && t.w){ ctx.fillStyle=c.line; ctx.font="bold 13px -apple-system,sans-serif";
        ctx.fillText(t.w,(xa+xb)/2,y1-3); } }
    ctx.textAlign="left";
  }
  // EDGE FREEDOM overlay (s_free): per WORD label, colour each boundary by whether it dips
  // to the noise floor. free (startKind silence/noise/clip, ~0 dB) = solid BLUE; embedded
  // (startKind word, high dB) = dashed ORANGE — blue/orange + solid/dashed so it reads
  // without colour. A word free on BOTH sides gets a faint blue underlay (a clean removal
  // candidate). When zoomed in far enough, the per-edge dB-above-floor is printed.
  const FREE_KINDS: Record<string, number>={silence:1,noise:1,clip:1};
  function edgeFree(kind?: string,db?: number){ if(kind!==undefined) return !!FREE_KINDS[kind]; return db!==undefined&&db<=6; }
  function freeTick(ctx: CanvasRenderingContext2D,x: number,y0: number,y1: number,free: boolean){
    ctx.strokeStyle = free ? "#3b7fe0" : "#e0913b"; ctx.lineWidth = free ? 3 : 2;
    ctx.setLineDash(free ? [] : [3,3]);
    ctx.beginPath(); ctx.moveTo(x,y0); ctx.lineTo(x,y1); ctx.stroke(); ctx.setLineDash([]);
  }
  function drawFreedom(ctx: CanvasRenderingContext2D,labels: SeqLabel[],xOf: (t:number)=>number,vis: (a:number,b:number)=>boolean,y0: number,y1: number,showDb: boolean){
    ctx.textAlign="center"; ctx.textBaseline="alphabetic";
    for(const t of labels){ if(t.kind!=="word"||!vis(t.start,t.end)) continue;
      const xa=xOf(t.start), xb=xOf(t.end);
      const fs=edgeFree(t.startKind,t.startDb), fe=edgeFree(t.endKind,t.endDb);
      if(fs&&fe){ ctx.fillStyle="rgba(59,127,224,0.16)"; ctx.fillRect(Math.min(xa,xb),y0,Math.max(1,Math.abs(xb-xa)),y1-y0); }
      freeTick(ctx,xa,y0,y1,fs); freeTick(ctx,xb,y0,y1,fe);
      if(showDb){ ctx.font="bold 14px -apple-system,sans-serif";
        if(t.startDb!==undefined){ ctx.fillStyle=fs?"#7fb0ff":"#e0a44e"; ctx.fillText(t.startDb.toFixed(0), xa+13, y0+15); }
        if(t.endDb!==undefined){ ctx.fillStyle=fe?"#7fb0ff":"#e0a44e"; ctx.fillText(t.endDb.toFixed(0), xb-13, y0+15); } } }
    ctx.textAlign="left";
  }

  // ── inline editing — drag a kept clip's edge to TRIM (op 1). Only active with --allow-write.
  // Like Descript: edge handles + ew-resize cursor, word-boundary snap, the trimmed span greyed
  // (not vanished), visible undo. The commit dispatches exec("edit.trim", …), handled in
  // edits-controller.ts.
  const HANDLE_PX=7;        // hit-radius (content px) for an edge handle
  const SNAP_SEC=0.12;      // word-boundary snap radius CAP (source seconds — governs low zoom)
  const SNAP_PX=6;          // snap radius in SCREEN px — at high zoom a fixed 0.12s was ~30px of
                            // stickiness, so the handle leapt word-edge to word-edge ("jump points",
                            // 2026-07-17). Pixel-scaled radius keeps the snap subtle at every zoom.
  const snapSec=()=>Math.min(SNAP_SEC,SNAP_PX/Math.max(1,V.pxps));
  const TRIM_MIN=0.03;      // smallest clip we let a trim leave
  // A trim parked AT the floor means "delete this clip": the drag went all the way across.
  // Committing the 30ms stub instead left trim residue (tau-suspect-sliver) — on one project every
  // one of those was later removed by hand — so the release deletes the clip outright.
  function atTrimFloor(s: {sourceStart?: number; sourceEnd?: number}, edge: string, src: number){
    return edge==="end"?src<=s.sourceStart!+TRIM_MIN+1e-6:src>=s.sourceEnd!-TRIM_MIN-1e-6; }
  function segEdgeX(i: number,edge: string){ const L=V.layout[i]; return edge==="start"?L.x:L.x+L.w; }
  // All clip edges within grab range, nearest first. At a cut point the previous clip's
  // END and the next clip's START coincide (the removed seg collapses to ~0px) — returning
  // only the scan-order first made the far edge un-grabbable: drag right on what LOOKS like
  // a clip start was an outward (clamped, frozen) drag of the previous clip's end. The drag
  // locks onto one of the coincident edges by its first movement direction (winDragMove).
  function edgeCands(cx: number){ if(!EDIT||V.pxps<WORD_MIN_PXPS) return [];
    const out=[];
    for(let i=0;i<V.segs.length;i++){ const s=V.segs[i]; if(s.type!=="kept"||isSped(s))continue; const L=V.layout[i];
      if(Math.abs(cx-L.x)<=HANDLE_PX) out.push({segIdx:i,edge:"start",d:Math.abs(cx-L.x)});
      if(Math.abs(cx-(L.x+L.w))<=HANDLE_PX) out.push({segIdx:i,edge:"end",d:Math.abs(cx-(L.x+L.w))}); }
    out.sort(function(a,b){ return a.d-b.d; }); return out; }
  function edgeHit(cx: number){ const c=edgeCands(cx); return c.length?c[0]:null; }
  // ── coincident-seam disambiguation ──────────────────────────────────────────
  // At a cut point the LEFT clip's END and the RIGHT clip's START sit (near-)on the
  // same x, so "which edge?" can't come from x alone — and the old first-movement
  // lock stole "drag right" for the next clip's start, making it impossible to
  // EXTEND the left clip at a seam. The pointer's HALF of the wave band decides
  // instead: top half = left clip's end, bottom half = right clip's start (the
  // overlay draws matching half-height handles). Both drag directions then mean
  // trim-or-extend of THAT edge.
  function seamPair(cands: {segIdx: number; edge: string; d: number}[]){
    if(cands.length<2) return null;
    const a=cands[0], b=cands.find(c=>c.edge!==a.edge); if(!b) return null;
    if(Math.abs(segEdgeX(a.segIdx,a.edge)-segEdgeX(b.segIdx,b.edge))>HANDLE_PX) return null;
    return { end:(a.edge==="end"?a:b), start:(a.edge==="start"?a:b) };
  }
  function pickEdge(cands: {segIdx: number; edge: string; d: number}[], topHalf: boolean){
    const p=seamPair(cands); if(!p) return cands.length?cands[0]:null;
    return topHalf?p.end:p.start;
  }
  function eTopHalf(e: MouseEvent){ const c=A("#fold"); const rect=c.getBoundingClientRect();
    return (e.clientY-rect.top)*DPR < (RB+c.height)/2; }
  // Which half an edge's handle occupies in the overlay: "top"/"bottom" at a coincident
  // seam (end above, start below), null = isolated edge, full height. Coincident edges
  // are always order-adjacent (separated by a ~0px removed seg), so scan ±2 neighbours.
  function seamHalf(i: number, edge: string){
    const x=segEdgeX(i,edge); const other=edge==="end"?"start":"end";
    for(let j=Math.max(0,i-2);j<=Math.min(V.segs.length-1,i+2);j++){
      if(j===i) continue; const t=V.segs[j]; if(t.type!=="kept"||isSped(t)) continue;
      if(Math.abs(segEdgeX(j,other)-x)<=HANDLE_PX) return edge==="end"?"top":"bottom";
    }
    return null;
  }
  function xToSrc(i: number,cx: number){ const s=V.segs[i],L=V.layout[i]; const f=Math.max(0,Math.min(1,(cx-L.x)/Math.max(1,L.w)));
    return s.sourceStart!+f*(s.sourceEnd!-s.sourceStart!); }
  // snap a source time to the nearest word edge inside [lo,hi] (a clean, Descript-like
  // cut). The range is the clip PLUS any removed band an outward drag may reach into,
  // so restoring snaps to the removed words' edges too.
  function snapRange(lo: number,hi: number,src: number){ let best=src,bd=snapSec();
    for(const w of V.words){ if(w.e<lo||w.t>hi) continue;
      const a=Math.abs(w.t-src); if(a<bd){bd=a;best=w.t;} const b=Math.abs(w.e-src); if(b<bd){bd=b;best=w.e;} }
    return best; }
  // the removed band adjacent to a clip edge, when it can host an outward (trim-out)
  // drag: non-collapse mode only (collapsed gaps have no pixels), same source, and a
  // type that carries a source span. Returns the segment index or null.
  function outwardGapIdx(i: number,edge: string){ if(V.collapse)return null; const j=edge==="end"?i+1:i-1; const g=V.segs[j];
    return g&&(g.type==="visible-cut"||g.type==="collapsed-skip")&&g.sourceId===V.segs[i].sourceId?j:null; }
  /** The nearest clip on the same source in SOURCE order (not comp order) — the bound that
   *  keeps an extension from replaying material the comp already plays somewhere else. Only
   *  used when comp order gives no bound (a backward jump); in the ordinary forward case the
   *  comp-order neighbour IS this clip, and deferring to comp order keeps the client's rule
   *  identical to the trim builder's. */
  function sourceOrderBound(i: number,edge: "start"|"end"): number|null {
    const s=V.segs[i]; let best: number|null=null;
    for(let j=0;j<V.segs.length;j++){ if(j===i) continue; const n=V.segs[j];
      if(n.type!=="kept"||n.sourceId!==s.sourceId||n.sourceStart==null||n.sourceEnd==null) continue;
      if(edge==="start"){ if(n.sourceEnd<=s.sourceStart!+1e-6&&(best==null||n.sourceEnd>best)) best=n.sourceEnd; }
      else { if(n.sourceStart>=s.sourceEnd!-1e-6&&(best==null||n.sourceStart<best)) best=n.sourceStart; }
    }
    return best;
  }
  /** The recorded extent around a source time: the refClips span containing it, widest
   *  across the lanes. The last-resort bound — you can extend back to where the take itself
   *  begins, not one frame past it. */
  function recordingBound(refId: string|undefined,at: number,edge: "start"|"end"): number|null {
    const lanes=(refId&&V.refClips[refId])||null; if(!lanes) return null;
    let best: number|null=null;
    for(const lane of lanes) for(const cl of lane){
      if(at<cl[0]-1e-6||at>cl[1]+1e-6) continue;
      const b=edge==="start"?cl[0]:cl[1];
      if(best==null||(edge==="start"?b<best:b>best)) best=b;
    }
    return best;
  }
  // How far an edge can extend OUTWARD in source time: to the next/previous kept clip on
  // the SAME source (matching the trim builder's overlap guard). Gap segs between are
  // skipped — extending must not depend on whether/how the removed band is rendered
  // (a 150px marker for 32s, or zero pixels in collapse view). A source-change or comp
  // silence ends the scan.
  // Only a FORWARD-ordered neighbour bounds the edge. Across a backward jump the adjacent
  // clip sits LATER in the tape, so it constrains nothing — and buildCompTrimEdit skips its
  // overlap guard in exactly that case ("a reordered comp gets no bound — the user knows",
  // lib/fst/edits.ts). This used to clamp to the clip's own edge there, so the drag refused
  // an extension the server would have accepted: a clip landing right after a jump could
  // not be opened up, even with its first word audibly cut off. Fall back to the nearest clip
  // in SOURCE order (don't replay material the comp plays elsewhere), then the take's extent.
  function outwardRoom(i: number,edge: "start"|"end"): number {
    const s=V.segs[i];
    if(edge==="end"){
      for(let j=i+1;j<V.segs.length;j++){ const n=V.segs[j];
        if(n.type==="visible-cut"||n.type==="collapsed-skip"||n.type==="jump") continue;
        if(n.type==="kept"&&n.sourceId===s.sourceId&&n.sourceStart!>=s.sourceEnd!) return n.sourceStart!;
        break; }
      const gj=outwardGapIdx(i,"end"); if(gj!=null) return V.segs[gj].sourceEnd!;
      return sourceOrderBound(i,"end")??recordingBound(s.sourceId,s.sourceEnd!,"end")??s.sourceEnd!;
    }
    for(let j=i-1;j>=0;j--){ const n=V.segs[j];
      if(n.type==="visible-cut"||n.type==="collapsed-skip"||n.type==="jump") continue;
      if(n.type==="kept"&&n.sourceId===s.sourceId&&n.sourceEnd!<=s.sourceStart!) return n.sourceEnd!;
      break; }
    const gj=outwardGapIdx(i,"start"); if(gj!=null) return V.segs[gj].sourceStart!;
    return sourceOrderBound(i,"start")??recordingBound(s.sourceId,s.sourceStart!,"start")??s.sourceStart!;
  }
  function clientContentX(e: MouseEvent){ const rect=A("#fold").getBoundingClientRect(); return (e.clientX-rect.left)+V.scrollX; }
  function winDragMove(e: MouseEvent){ if(!IX.drag)return; const cx=clientContentX(e);
    if(!IX.drag.locked){ const dx=cx-IX.drag.startCx; if(Math.abs(dx)<2) return;
      // coincident edges at a cut point: the first movement direction says which one is
      // meant — right = trim the NEXT clip's start inward, left = the PREVIOUS clip's end.
      const want=dx>0?"start":"end";
      const pick=IX.drag.cands.find(function(c){ return c.edge===want; })||IX.drag.cands[0];
      const ps=V.segs[pick.segIdx];
      IX.drag.tauId=ps.tauId!; IX.drag.edge=pick.edge; IX.drag.segIdx=pick.segIdx;
      IX.drag.previewSrc=(pick.edge==="start"?ps.sourceStart!:ps.sourceEnd!);
      IX.drag.locked=true; IX.hoverEdge={segIdx:pick.segIdx,edge:pick.edge}; }
    const s=V.segs[IX.drag.segIdx],L=V.layout[IX.drag.segIdx];
    // TRIM OUT: past the clip edge the drag keeps the fold's own time scale — cursor px
    // beyond the edge ÷ pxps = SOURCE seconds restored (kept clips render ~1:1). It does
    // NOT map through the removed band's rendered width (a collapsed-skip marker shows
    // 30s in ~100px, so mapping through it made 5px ≈ 1.5s — coarse and jumpy — and a
    // zero-px band made extending impossible). Bounded by outwardRoom: the next clip's
    // material on this source, however the gap between is rendered.
    let src;
    const snap=e.altKey?(_lo: number,_hi: number,v: number)=>v:snapRange;   // ⌥ = free drag, no word snap
    if(IX.drag.edge==="end"){
      const over=cx-(L.x+L.w);
      src=over>0?s.sourceEnd!+over/V.pxps:xToSrc(IX.drag.segIdx,cx);
      const hiB=outwardRoom(IX.drag.segIdx,"end");
      src=Math.max(s.sourceStart!+TRIM_MIN,Math.min(hiB,snap(s.sourceStart!,hiB,src)));
    }else{
      const under=L.x-cx;
      src=under>0?s.sourceStart!-under/V.pxps:xToSrc(IX.drag.segIdx,cx);
      const loB=outwardRoom(IX.drag.segIdx,"start");
      src=Math.min(s.sourceEnd!-TRIM_MIN,Math.max(loB,snap(loB,s.sourceEnd!,src)));
    }
    IX.drag.previewSrc=src; draw(); }
  function winDragUp(){ window.removeEventListener("mousemove",winDragMove); window.removeEventListener("mouseup",winDragUp);
    const d=IX.drag; IX.drag=null; A("#fold").style.cursor=""; if(!d)return;
    const s=V.segs[d.segIdx]; const orig=d.edge==="start"?s.sourceStart!:s.sourceEnd!;
    if(Math.abs(d.previewSrc-orig)<0.02){ draw(); return; }   // negligible move = no-op
    if(atTrimFloor(s,d.edge,d.previewSrc)&&s.tauId){ exec("edit.removeClip",{tauId:s.tauId}); return; }
    // The trim COMMIT (optimistic/round-trip write) lives in edits-controller.ts — dispatch it
    // through the command table. orig rides along for the extended/trimmed message + direction.
    exec("edit.trim",{tauId:d.tauId,edge:d.edge,toSrcTime:d.previewSrc,orig:orig}); }

  // ── marquee selection (both lanes) — drag on a clip body selects a range; edge
  // handles fine-tune it; Delete removes it (fold lane, splitting clips as needed)
  // or silences it (source lane, one track). The server decomposes the range into
  // trim/cut/redact primitives and applies them as ONE undo unit (/edit/delete-range).
  const SEL_MIN=0.05;     // smallest span a marquee keeps (below = accidental)
  // x→comp-time, clamped + monotone across removed bands (marquee needs every x to map)
  function xToCompC(px: number){ let last: number|null=null;
    for(let i=0;i<V.layout.length;i++){ const s=V.segs[i],L=V.layout[i]; if(!s.playable)continue;
      if(px<L.x) return last!=null?last:s.outStart!;
      if(px<=L.x+L.w){ const sp=Math.max(1e-6,s.outEnd!-s.outStart!); return s.outStart!+(px-L.x)/Math.max(1,L.w)*sp; }
      last=s.outEnd!; }
    return last!=null?last:0; }
  function clearSel(){ if(!SEL.foldSel&&!SEL.laneSel)return; SEL.foldSel=null; SEL.laneSel=null; updateSelBar(); draw(); drawSrc(); }
  /** `t`, held on the near side of a sped clip a selection from `from` would run into. */
  function heldAt(spans: [number, number][],from: number,t: number){ const r=roomAround(spans,from); return r?Math.max(r[0],Math.min(r[1],t)):from; }
  function selMove(e: MouseEvent){ if(!IX.selDrag)return;
    if(IX.selDrag.kind==="fold"){ const cx=clientContentX(e);
      if(!IX.selDrag.armed){ if(Math.abs(cx-IX.selDrag.startX)<4)return; IX.selDrag.armed=true; }
      const m=IX.selDrag.mode, t=heldAt(spedInComp(V.segs),m==="new"?IX.selDrag.anchor!:SEL.foldSel![m==="t0"?"t1":"t0"],xToCompC(cx));
      if(IX.selDrag.mode==="new") SEL.foldSel={t0:asComp(Math.min(IX.selDrag.anchor!,t)),t1:asComp(Math.max(IX.selDrag.anchor!,t))};
      else{ SEL.foldSel![IX.selDrag.mode as "t0" | "t1"]=asComp(t);
        if(SEL.foldSel!.t0>SEL.foldSel!.t1){ const v=SEL.foldSel!.t0; SEL.foldSel!.t0=SEL.foldSel!.t1; SEL.foldSel!.t1=v; IX.selDrag.mode=IX.selDrag.mode==="t0"?"t1":"t0"; } }
      SEL.laneSel=null; draw(); updateSelBar();
    }else{ const rect=A("#src").getBoundingClientRect();
      if(!IX.selDrag.armed){ if(Math.abs(e.clientX-IX.selDrag.startX)<4)return; IX.selDrag.armed=true; }
      const m=IX.selDrag.mode, x=Math.max(IX.srcW0,Math.min(IX.srcW1,IX.srcW0+(e.clientX-rect.left)/rect.width*(IX.srcW1-IX.srcW0)));
      const t=heldAt(spedInSource(V.segs,laneInfo()?.ref),m==="new"?IX.selDrag.anchor!:SEL.laneSel![m==="t0"?"s1":"s0"],x);
      if(IX.selDrag.mode==="new"){ const li=laneInfo(); const lane=IX.selDrag.lane!;   // freeze the speaker NOW — laneInfo() is current here, but drifts under a #fold reseat before Delete commits (see SelectionSlice.laneSel)
        SEL.laneSel={lane:lane,name:(li&&li.names&&li.names[lane])||("track "+lane),ref:(li&&li.ref)||null,trackRef:(li&&li.trackIds&&li.trackIds[lane])||null,s0:asSeq(Math.min(IX.selDrag.anchor!,t)),s1:asSeq(Math.max(IX.selDrag.anchor!,t))}; }
      else{ SEL.laneSel![IX.selDrag.mode==="t0"?"s0":"s1"]=asSeq(t);
        if(SEL.laneSel!.s0>SEL.laneSel!.s1){ const v=SEL.laneSel!.s0; SEL.laneSel!.s0=SEL.laneSel!.s1; SEL.laneSel!.s1=v; IX.selDrag.mode=IX.selDrag.mode==="t0"?"t1":"t0"; } }
      SEL.foldSel=null; drawSrc(); updateSelBar(); } }
  function selUp(){ window.removeEventListener("mousemove",selMove); window.removeEventListener("mouseup",selUp);
    const d=IX.selDrag; IX.selDrag=null; if(!d)return;
    if(!d.armed){ clearSel(); return; }               // plain click — clear; the click handler seeks
    // Same self-expiring guard rule as gutterUp: a mouseup off-canvas fires no click, and a
    // stuck guard would swallow the NEXT legitimate click on that lane.
    if(d.kind==="fold"){ IX.foldSelGuard=true; setTimeout(()=>{ IX.foldSelGuard=false; },0);
      if(SEL.foldSel&&SEL.foldSel.t1-SEL.foldSel.t0<SEL_MIN)SEL.foldSel=null; draw(); }
    else{ IX.srcClickGuard=true; setTimeout(()=>{ IX.srcClickGuard=false; },0);
      if(SEL.laneSel&&SEL.laneSel.s1-SEL.laneSel.s0<SEL_MIN)SEL.laneSel=null; drawSrc(); }
    updateSelBar(); }
  const selbar=document.createElement("div"); selbar.id="selbar"; selbar.style.display="none"; document.body.appendChild(selbar);
  function selBtn(label: string,cls: string,fn: ()=>void){ const b=document.createElement("button"); if(cls)b.className=cls; b.textContent=label; b.onmousedown=function(e){e.preventDefault();}; b.onclick=fn; return b; }
  function updateSelBar(){
    // A clicked clip is removed with its corner ✕ (drawn on the canvas, see drawBody) or ⌫ —
    // no floating bar: the old "✂ remove clip" bar showed for whatever clip playback was on.
    if(!EDIT||(!SEL.foldSel&&!SEL.laneSel)){ selbar.style.display="none"; return; }
    selbar.innerHTML=""; let x,y;
    if(SEL.foldSel){ const c=A("#fold"),rect=c.getBoundingClientRect();
      const x0=compToX(SEL.foldSel.t0),x1=compToX(SEL.foldSel.t1);
      x=rect.left+((x0>=0&&x1>=0?(x0+x1)/2:(x0>=0?x0:x1))-V.scrollX); y=rect.top+6;
      selbar.appendChild(selBtn("✂ delete "+(SEL.foldSel.t1-SEL.foldSel.t0).toFixed(2)+"s","",()=>exec("sel.deleteOrSilence")));
    }else{ const c=A("#src"),rect=c.getBoundingClientRect();
      const li=laneInfo();   // widget-private ux.laneInfo (source-lane), read through the getter
      const sp=SEL.laneSel!.name;   // the frozen-at-creation speaker (survives a reseat — matches what doSilenceSel commits)
      const laneCss=li?(li.cssH-li.rulerCss)/li.NT:40;
      x=rect.left+((SEL.laneSel!.s0+SEL.laneSel!.s1)/2-IX.srcW0)/Math.max(1e-6,IX.srcW1-IX.srcW0)*rect.width;
      y=rect.top+(li?li.rulerCss:0)+SEL.laneSel!.lane*laneCss+4;
      // the button says what Silence will cut (the lane's preview), the hover lists the spans
      const pv=li?.silencePv, cut=pv&&pv.length?pv.reduce((t,x)=>t+x.s1-x.s0,0):SEL.laneSel!.s1-SEL.laneSel!.s0;
      const b=selBtn("silence "+sp+" "+cut.toFixed(2)+"s","",()=>exec("sel.deleteOrSilence"));
      if(pv&&pv.length) b.title="silences "+pv.map((x)=>fmt(x.s0)+"–"+fmt(x.s1)).join(", ")+": what the edit will cut, with any kept sliver under a frame folded in";
      selbar.appendChild(b); }
    selbar.appendChild(selBtn("✕","selx",clearSel));
    selbar.style.display="flex";
    const bw=selbar.offsetWidth||120;
    selbar.style.left=Math.max(4,Math.min(window.innerWidth-bw-4,x-bw/2))+"px";
    selbar.style.top=Math.max(4,y)+"px"; }

  // ── audition gutter (docs/audition-design.md Part 1, slice 4) — the thin ruler strip at
  // the top of the fold lane arms the audition range BY HAND: drag = new range, grab an
  // armed edge = resize. AUDITION-ONLY: it never deletes or edits anything (delete-range
  // keeps its own marquee gesture on the clip body), so it is NOT gated on EDIT.
  let gutterDrag: { mode: "new" | "t0" | "t1"; anchor: number; startX: number; armed: boolean } | null = null;
  let gutterGuard = false;   // swallow the click the browser fires after a gutter mouseup
  // Marker hit targets in DEVICE-x, rebuilt every draw (one per drawn bucket, so what you
  // can click is exactly what you can see).
  const markHits: { x: number; nav: number }[] = [];
  /** The picked clip's ✕ as last drawn (device px, canvas-relative), and a guard so its click isn't also a seek. */
  let pickDel: { x: number; y: number; r: number; tauId: string } | null = null;
  let pickDelGuard = false;
  function onPickDel(e: MouseEvent){ if(!pickDel||!V.pick) return false; const rect=A("#fold").getBoundingClientRect();
    const dx=(e.clientX-rect.left)*DPR-pickDel.x, dy=(e.clientY-rect.top)*DPR-pickDel.y; return dx*dx+dy*dy<=pickDel.r*pickDel.r; }
  function inOverviewY(e: MouseEvent){ const rect=A("#fold").getBoundingClientRect();
    return (e.clientY-rect.top)*DPR < OVERB; }
  function inMarkerY(e: MouseEvent){ const rect=A("#fold").getBoundingClientRect();
    const y=(e.clientY-rect.top)*DPR; return y>=OVERB && y<OVERB+MARKB; }
  /** Click anywhere in the overview → centre the fold there. The strip maps the whole
   *  composition across the canvas, so this is content-space scrolling, not a seek: the
   *  playhead does not move, only the window. */
  function overviewScroll(e: MouseEvent){
    if(!(V.totalPx>0)) return;
    const c=A("#fold"), rect=c.getBoundingClientRect();
    const frac=Math.max(0,Math.min(1,(e.clientX-rect.left)/rect.width));
    V.scrollX=frac*V.totalPx-c.clientWidth/2; clampScroll(); draw(); drawSrc();
  }
  /** the marker nearest this event's x, within a click radius — or null */
  function markerHit(e: MouseEvent): number | null {
    if(!markHits.length) return null;
    const rect=A("#fold").getBoundingClientRect(); const X=(e.clientX-rect.left)*DPR;
    let best: number|null=null, bd=Infinity;
    for(const h of markHits){ const d=Math.abs(h.x-X); if(d<bd){ bd=d; best=h.nav; } }
    return bd<=8 ? best : null;
  }
  // The gutter owns the header BELOW the marker lane. Without excluding MARKB a marker click
  // would start an audition-range drag instead.
  function inGutterY(e: MouseEvent){ const rect=A("#fold").getBoundingClientRect();
    const y=(e.clientY-rect.top)*DPR; return y>=OVERB+MARKB && y<RB; }
  function gutterEdgeHit(cx: number): "t0" | "t1" | null {
    if(!PB.audRange) return null;
    for(const k of ["t0","t1"] as const){ const t=k==="t0"?PB.audRange[0]:PB.audRange[1];
      const hx=compToXClamped(t); if(hx>=0&&Math.abs(cx-hx)<=HANDLE_PX) return k; }
    return null; }
  function gutterMove(e: MouseEvent){ if(!gutterDrag) return;
    const cx=clientContentX(e);
    if(!gutterDrag.armed){ if(Math.abs(cx-gutterDrag.startX)<4) return; gutterDrag.armed=true; }
    const t=xToCompC(cx);
    if(gutterDrag.mode==="new"){ exec("aud.arm",{c0:Math.min(gutterDrag.anchor,t),c1:Math.max(gutterDrag.anchor,t),source:"gutter"}); return; }
    const r=PB.audRange; if(!r) return;
    let c0: number=r[0], c1: number=r[1];
    if(gutterDrag.mode==="t0") c0=t; else c1=t;
    if(c0>c1){ const v=c0; c0=c1; c1=v; gutterDrag.mode=gutterDrag.mode==="t0"?"t1":"t0"; }
    // an edge resize is the user taking manual control — provenance becomes "gutter" (and a
    // lint-armed range's finding detaches; the range no longer IS the finding's span)
    exec("aud.arm",{c0,c1,source:"gutter"}); }
  function gutterUp(){ window.removeEventListener("mousemove",gutterMove); window.removeEventListener("mouseup",gutterUp);
    const d=gutterDrag; gutterDrag=null; A("#fold").style.cursor=""; if(!d) return;
    // Swallow the click the browser fires from this same mouseup — but SELF-EXPIRE it: a
    // mouseup outside the canvas fires no #fold click, and a stuck guard would eat the next
    // legitimate body click. The click event dispatches synchronously after mouseup, so a
    // 0-timeout clears the flag right after the click (or the no-click) has passed.
    gutterGuard=true; setTimeout(()=>{ gutterGuard=false; },0);
    // a sub-threshold new drag arms nothing; an accidental sliver disarms (SEL_MIN parity)
    if(d.armed&&d.mode==="new"&&PB.audRange&&PB.audRange[1]-PB.audRange[0]<SEL_MIN) exec("aud.disarm");
    draw(); }

  // edge-drag overlay: handles on every kept clip edge + the live trim preview
  function drawEditOverlay(ctx: CanvasRenderingContext2D,W: number,H: number){ if(!EDIT||V.pxps<WORD_MIN_PXPS) return;
    const midY=(RB+H)/2;
    for(let i=0;i<V.segs.length;i++){ const s=V.segs[i]; if(s.type!=="kept"||isSped(s))continue;
      for(const edge of ["start","end"]){ const X=(segEdgeX(i,edge)-V.scrollX)*DPR; if(X<-4||X>W+4)continue;
        const hot=IX.hoverEdge&&IX.hoverEdge.segIdx===i&&IX.hoverEdge.edge===edge;
        // coincident seam → the end handle owns the TOP half, the start handle the BOTTOM
        // half (matches pickEdge's pointer-half rule); isolated edges stay full height.
        const half=seamHalf(i,edge);
        const y0=half==="bottom"?midY+2:RB+2, y1=half==="top"?midY-2:H-6;
        // Which side of the line is THIS handle's material? An "end" handle owns the clip to
        // its left, a "start" handle the clip to its right. At a seam the two handles sit on
        // the same x, so that ownership is the only thing distinguishing them — and until you
        // committed to a drag, nothing on screen said it (the trim/extend label below fires
        // mid-drag, too late to help you choose). Both cues point the same way: dir.
        const dir=edge==="end"?-1:1;
        // HOVER: wash the owned clip, fading away from the seam. The side that lights up is
        // the side that will move. Confined to this handle's half, so at a seam the top wash
        // runs left and the bottom wash runs right — the pair reads at a glance.
        if(hot){ const reach=Math.min(60*DPR,V.layout[i].w*DPR);
          const g=ctx.createLinearGradient(X,0,X+dir*reach,0);
          g.addColorStop(0,"rgba(255,210,78,0.22)"); g.addColorStop(1,"rgba(255,210,78,0)");
          ctx.fillStyle=g; ctx.fillRect(Math.min(X,X+dir*reach),y0,reach,y1-y0); }
        ctx.strokeStyle=hot?"#ffd24e":"rgba(255,210,78,0.35)"; ctx.lineWidth=hot?3:2;
        ctx.beginPath(); ctx.moveTo(X,y0); ctx.lineTo(X,y1); ctx.stroke();
        // AT REST: the grip marks are chevrons aimed back into the owned clip (a flag planted
        // in its own territory) rather than symmetric notches, so a seam pair is legible while
        // scanning, without hovering each one.
        const nys=half==="bottom"?[midY+10,midY+20,midY+30]:[RB+12,RB+22,RB+32];
        ctx.fillStyle=hot?"#ffd24e":"rgba(255,210,78,0.4)";
        for(const yy of nys){ ctx.beginPath(); ctx.moveTo(X+dir*8,yy+3); ctx.lineTo(X+dir*2,yy); ctx.lineTo(X+dir*2,yy+6); ctx.closePath(); ctx.fill(); } } }
    if(IX.drag){ const s=V.segs[IX.drag.segIdx];
      // outward (trim-out) preview lives in the neighbouring removed band — map
      // previewSrc through whichever segment's span contains it
      const out=(IX.drag.edge==="end"&&IX.drag.previewSrc>s.sourceEnd!+1e-9)||(IX.drag.edge==="start"&&IX.drag.previewSrc<s.sourceStart!-1e-9);
      const gj=out?outwardGapIdx(IX.drag.segIdx,IX.drag.edge):null;
      const mi=gj!=null?gj:IX.drag.segIdx; const m=V.segs[mi],ML=V.layout[mi]; const sp=Math.max(1e-6,m.sourceEnd!-m.sourceStart!);
      const X=(ML.x+(IX.drag.previewSrc-m.sourceStart!)/sp*ML.w-V.scrollX)*DPR; const EX=(segEdgeX(IX.drag.segIdx,IX.drag.edge)-V.scrollX)*DPR;
      // inward = darken what's leaving; outward = warm-tint what's coming back
      ctx.fillStyle=out?"rgba(255,180,60,0.20)":"rgba(0,0,0,0.52)"; ctx.fillRect(Math.min(X,EX),RB,Math.abs(EX-X),H-RB-4);
      ctx.strokeStyle=RAWCOL; ctx.lineWidth=2; ctx.setLineDash([5,3]); ctx.beginPath(); ctx.moveTo(X,RB); ctx.lineTo(X,H); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle=RAWCOL; ctx.font="14px sans-serif"; ctx.textAlign=IX.drag.edge==="end"?"right":"left";
      const del=!out&&atTrimFloor(s,IX.drag.edge,IX.drag.previewSrc);
      ctx.fillText(del?"✕ release to remove clip":(out?"extend ":"trim ")+IX.drag.edge,X+(IX.drag.edge==="end"?-5:5),RB+15); ctx.textAlign="left"; }
    // marquee selection band + fine-tune handles (blue — distinct from the amber trim handles)
    if(SEL.foldSel){ const cx0=compToX(SEL.foldSel.t0), cx1=compToX(SEL.foldSel.t1);
      if(cx0>=0&&cx1>=0){ const X0=(cx0-V.scrollX)*DPR, X1=(cx1-V.scrollX)*DPR;
        ctx.fillStyle="rgba(90,150,230,0.16)"; ctx.fillRect(X0,RB,X1-X0,H-RB-4);
        ctx.strokeStyle="#5a96e6"; ctx.lineWidth=2; ctx.strokeRect(X0,RB,X1-X0,H-RB-4);
        for(const X of [X0,X1]){ ctx.fillStyle="#7fb0ff"; for(const yy of [RB+12,RB+22,RB+32]) ctx.fillRect(X-3,yy,6,6); }
        ctx.fillStyle="#7fb0ff"; ctx.font="14px sans-serif";
        ctx.fillText((SEL.foldSel.t1-SEL.foldSel.t0).toFixed(2)+"s selected",Math.min(X0,X1)+6,H-10); } }
    if(SEL.foldSel||SEL.laneSel) updateSelBar();
  }

  const widget: Widget = {
    id: "fold",
    // Fold-lane DOM wiring lives here at mount (moved verbatim from main.ts): the zoom buttons,
    // the #fold wheel (zoom/pan), the click (seek + source relock), the
    // dblclick (audition), and the EDIT-only hover/mousedown gestures (trim edge drag + marquee).
    // drawSrc arrives via the sanctioned Ctx handle; startAt/audition/unfocusSrc via deps.
    mount(ctx: Ctx){
      drawSrc = ctx.drawSrc;   // capture the sanctioned source-lane repaint handle
      document.querySelectorAll<HTMLElement>(".zoom").forEach(b=>b.onclick=()=>setZoom(+b.dataset.z!));
      A("#fold").addEventListener("wheel",(e: WheelEvent)=>{ e.preventDefault();
        if(e.shiftKey||e.ctrlKey||e.metaKey){
          const rect=A("#fold").getBoundingClientRect(); const cssX=e.clientX-rect.left; const contentPx=V.scrollX+cssX;
          const np=Math.max(2,Math.min(6000,V.pxps*Math.exp(-e.deltaY*0.0015))); const f=np/V.pxps; V.pxps=np;
          document.querySelectorAll(".zoom").forEach(x=>x.classList.remove("on"));
          relayout(); V.scrollX=contentPx*f-cssX; clampScroll(); draw(); drawSrc();
        } else { V.scrollX+=(Math.abs(e.deltaX)>Math.abs(e.deltaY)?e.deltaX:e.deltaY); clampScroll(); draw(); drawSrc(); }
      },{passive:false});
      A("#fold").addEventListener("click",(e: MouseEvent)=>{ if(IX.foldSelGuard){ IX.foldSelGuard=false; return; }   // a marquee just ended — not a seek
        if(gutterGuard){ gutterGuard=false; return; }   // a gutter drag just ended — not a seek
        if(inGutterY(e)) return;   // the gutter is audition-only — never a seek/disarm
        const rect=A("#fold").getBoundingClientRect(); const px=(e.clientX-rect.left)+V.scrollX;
        if(EDIT&&edgeHit(px))return;   // clicked a trim handle, not the clip body — don't seek
        unfocusSrc(); exec("aud.disarm"); PR.probSrcRange=null;
        if(pickDelGuard){ pickDelGuard=false; return; }   // the ✕ was clicked — not a seek
        V.pick=null;   // a click picks the clip under it, or (off every clip) nothing
        for(let i=0;i<V.layout.length;i++){ const L=V.layout[i]; if(px>=L.x&&px<L.x+L.w){ V.sel=i; const s=V.segs[i]; if(EDIT&&s.type==="kept"&&s.tauId&&!isSped(s)) V.pick=s.tauId; const c=xToComp(px); PB.headC=asComp(c); if(PB.playing) startAt(c); draw(); drawSrc(); updateSelBar(); break; } }
        if(V.pick===null) draw(); });
      A("#fold").addEventListener("dblclick",(e: MouseEvent)=>{ const rect=A("#fold").getBoundingClientRect(); const px=(e.clientX-rect.left)+V.scrollX;
        for(let i=0;i<V.layout.length;i++){ const L=V.layout[i]; if(px>=L.x&&px<L.x+L.w){ const s=V.segs[i]; if(s.sourceStart!==undefined&&s.sourceEnd!==undefined) audition(s.sourceStart,s.sourceEnd,s.sourceId); break; } } });
      // audition gutter (NOT EDIT-gated — it arms listening, never an edit): mousedown in the
      // top ruler strip starts a new-range drag, or grabs an armed edge to resize. The cursor
      // hint mousemove covers the gutter; the EDIT mousemove/mousedown below skip it.
      A("#fold").addEventListener("mousemove",(e: MouseEvent)=>{ if(gutterDrag||IX.drag||IX.selDrag) return;
        if(!inGutterY(e)){ if(!EDIT&&A("#fold").style.cursor) A("#fold").style.cursor=""; return; }
        A("#fold").style.cursor=gutterEdgeHit(clientContentX(e))?"ew-resize":"crosshair"; });
      // Marker lane: a click selects that finding in the panel. Routed through problems.jump
      // (the same command a row click fires), so selection, scroll-into-view and arming all
      // behave identically whether you click the list or the timeline.
      A("#fold").addEventListener("mousedown",(e: MouseEvent)=>{ if(!inMarkerY(e)) return;
        const nav=markerHit(e); if(nav==null) return;
        e.preventDefault(); e.stopPropagation(); exec("problems.jump",nav); });
      // The picked clip's corner ✕ — before the EDIT trim/marquee handlers on this element.
      A("#fold").addEventListener("mousedown",(e: MouseEvent)=>{ if(SY.frozen||!onPickDel(e)) return;
        e.preventDefault(); e.stopImmediatePropagation(); pickDelGuard=true;
        const tid=pickDel!.tauId; pickDel=null; V.pick=null; exec("edit.removeClip",{tauId:tid}); });
      // Overview: click or drag to move the window over the episode.
      A("#fold").addEventListener("mousedown",(e: MouseEvent)=>{ if(!inOverviewY(e)) return;
        e.preventDefault(); e.stopPropagation(); overviewScroll(e);
        const mv=(ev: MouseEvent)=>overviewScroll(ev);
        const up=()=>{ window.removeEventListener("mousemove",mv); window.removeEventListener("mouseup",up); };
        window.addEventListener("mousemove",mv); window.addEventListener("mouseup",up); });
      A("#fold").addEventListener("mousemove",(e: MouseEvent)=>{ if(gutterDrag||IX.drag||IX.selDrag) return;
        if(inOverviewY(e)||onPickDel(e)){ A("#fold").style.cursor="pointer"; return; }
        if(!inMarkerY(e)) return;
        A("#fold").style.cursor=markerHit(e)!=null?"pointer":""; });
      A("#fold").addEventListener("mousedown",(e: MouseEvent)=>{ if(!inGutterY(e)) return;
        e.preventDefault(); const cx=clientContentX(e);
        const k=gutterEdgeHit(cx);
        gutterDrag = k ? {mode:k,anchor:xToCompC(cx),startX:cx,armed:true}
                       : {mode:"new",anchor:xToCompC(cx),startX:cx,armed:false};
        window.addEventListener("mousemove",gutterMove); window.addEventListener("mouseup",gutterUp); });
      if(EDIT){
        // Over a sped clip (its badge is drawn in drawBody): why nothing on it can be grabbed.
        A("#fold").addEventListener("mousemove",(e: MouseEvent)=>{ const cx=clientContentX(e);
          const s=inGutterY(e)||inOverviewY(e)||inMarkerY(e)?undefined:V.segs.find((s,i)=>isSped(s)&&cx>=V.layout[i].x&&cx<V.layout[i].x+V.layout[i].w);
          A("#fold").title=s?SPED_WHY:""; });
        // The overview and marker strips are navigation, not clips: their own handlers above own
        // them. Without this skip a click-drag in the overview armed a marquee (→ "remove N
        // clips") and this hover cleared the overview's pointer cursor.
        A("#fold").addEventListener("mousemove",function(e: MouseEvent){ if(IX.drag) return; if(inGutterY(e)||inOverviewY(e)||inMarkerY(e)||onPickDel(e)) return;   // gutter cursor is handled above
          const h=pickEdge(edgeCands(clientContentX(e)),eTopHalf(e));
          if((h&&!IX.hoverEdge)||(!h&&IX.hoverEdge)||(h&&IX.hoverEdge&&(h.segIdx!==IX.hoverEdge.segIdx||h.edge!==IX.hoverEdge.edge))){ IX.hoverEdge=h; draw(); }
          A("#fold").style.cursor=h?"ew-resize":""; });
        A("#fold").addEventListener("mousedown",function(e: MouseEvent){ if(SY.frozen)return; if(inGutterY(e)||inOverviewY(e)||inMarkerY(e))return;   // the gutter / overview / marker handlers above own those strips
          const cx=clientContentX(e);
          // active selection's fine-tune handles win over the (permanent) trim handles
          if(SEL.foldSel){ for(const k of ["t0","t1"] as const){ const hx=compToX(SEL.foldSel[k]);
            if(hx>=0&&Math.abs(cx-hx)<=HANDLE_PX){ e.preventDefault();
              IX.selDrag={kind:"fold",mode:k,armed:true,startX:cx};
              window.addEventListener("mousemove",selMove); window.addEventListener("mouseup",selUp); return; } } }
          const cands=edgeCands(cx);
          if(cands.length){
            // the pointer's half already resolved WHICH edge (pickEdge) — lock to it now;
            // the first-movement direction pick in winDragMove is a dead path for seams.
            e.preventDefault(); const h=pickEdge(cands,eTopHalf(e))!; const s=V.segs[h.segIdx];
            IX.drag={tauId:s.tauId!,edge:h.edge as "start"|"end",segIdx:h.segIdx,previewSrc:(h.edge==="start"?s.sourceStart!:s.sourceEnd!),
                  cands:[h] as {segIdx:number;edge:"start"|"end"}[],startCx:cx,locked:true};
            IX.hoverEdge={segIdx:h.segIdx,edge:h.edge};
            window.addEventListener("mousemove",winDragMove); window.addEventListener("mouseup",winDragUp); return; }
          // clip body: arm a marquee — becomes a selection after 4px of movement, else a plain
          // click (seek). Same zoom gate as the trim handles (the overlay that draws it is off below).
          if(V.pxps<WORD_MIN_PXPS) return;
          if(!roomAround(spedInComp(V.segs),xToCompC(cx))){ clearSel(); return; }   // a sped clip — the click still seeks
          IX.selDrag={kind:"fold",mode:"new",anchor:xToCompC(cx),armed:false,startX:cx};
          window.addEventListener("mousemove",selMove); window.addEventListener("mouseup",selUp); });
      }
    },
    commands: [
      // fold.showRange — the old jumpToProblem, now owned here (problems.ts execs it with a ShowRangeArg).
      { id:"fold.showRange", run(arg){ jumpToProblem(arg.t,arg.tEnd,arg.arm,arg.finding); } },
      // Repaint after problems.ts republishes PR.markers (a relint, a filter/sort change).
      // A command, not an import: widgets never reach into each other.
      { id:"fold.repaint", run(){ scheduleDraw(); } },
      // sel.clear — clear both marquee selections (the Escape keydown execs it). sel.deleteOrSilence
      // is registered in edits-controller.ts (it calls doDeleteSel/doSilenceSel).
      { id:"sel.clear", run(){ clearSel(); } },
    ],
  };
  return { widget, draw, relayout, clampScroll, compToX, ensureVisible, jumpTo,
    segAtBiasAfter, refParam, tilesPeak, drawTiled, getLabels, drawLabels, drawFreedom,
    updateZoomLabel, updateSelBar, selMove, selUp, clearSel };
}
