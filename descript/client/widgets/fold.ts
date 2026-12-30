// client/widgets/fold.ts — the fold lane: the composition with its cuts folded in (#fold).
//
// Owns the lane's camera (zoom, scroll, jumps), its painting, and its pointer gestures: seek, the
// clip-edge trim, the press that starts a marquee (widgets/marquee.ts), the audition gutter, the marker strip and the whole-episode overview.
//
// A draw computes a frame from the store (client/fold-frame.ts) and paints it (fold-paint.ts). The
// pointer handlers ask that frame what is under them, one switch per gesture. The arithmetic is in
// modules that run in node: those two, lib/fst/layout.ts (where segments sit) and
// client/trim-drag.ts (a dragged edge).
//
// In: the store's slices, and FoldDeps. Out: pixels, camera and selection writes to the store, and
// edits, which it only ever dispatches (exec "edit.trim", "edit.removeClip", "sel.deleteOrSilence").
// It never imports another widget; main.ts wires what crosses.

import { outOf, srcOf } from "../../lib/coordinate-clock.js";
import { between, earlier, later, refAsSeq } from "../../lib/clock-types.js";
import type { CompT, RefT } from "../../lib/clock-types.js";
import { store, type LintRowLike } from "../store.js";
import { asComp } from "../time.js";
import { exec, type Widget, type Ctx } from "../registry.js";
import { clearFetchQueue, zoomBucket } from "../peaks.js";
import { createTilePainter } from "../tile-painter.js";
import { createLabels } from "../label-painter.js";
import { DPR, WORD_MIN_PXPS } from "../paint.js";
import { foldFrame, foldHitAt, OVERB, overviewPx, segmentAt, timeHeldAt, spaceGripAt, trimEdgeAt, type FoldFrame, type FoldTarget } from "../fold-frame.js";
import { paintFold } from "../fold-paint.js";
import { zoomFactor } from "../wheel-zoom.js";
import { SEL_MIN, type Marquee } from "../marquee-drag.js";
import { A, context2d, pointIn } from "../dom.js";
import { foldClicks } from "../click-guard.js";
import { findingListen } from "../aud-policy.js";
import * as layout from "../../lib/fst/layout.js";
import { atTrimFloor, dragSource, seated } from "../trim-drag.js";
import { showHint, TOO_FAR_OUT } from "../hint.js";
import { dragSpace, sameSpace, spaceBeside, spaceNow, type SpaceGrip } from "../space-drag.js";
import { isSped, SPED_WHY } from "../../lib/fst/sped-clips.js";
import { isSourced, keptAt } from "../../lib/fst/types.js";

export interface FoldDeps {
  /** seek + play the comp transport at comp-time c (transport.startAt) — #fold click mid-play */
  startAt: (c: CompT) => void;
  /** fire-and-forget /audition of [s0,s1] on ref (transport.audition) — #fold dblclick */
  audition: (s0: number, s1: number, ref?: string | null) => void;
  /** relock the source panel to the comp transport (transport.unfocusSrc) — nav + #fold click */
  unfocusSrc: () => void;
  /** the marquee (widgets/marquee.ts): a press on a clip starts one, a draw moves its bar along */
  marquee: Marquee;
  /** the section a draw has as the current one, -1 for none (widgets/sections.ts) */
  atSection: (i: number) => void;
  /** the lane has been drawn: what lies along it follows (widgets/music-strip.ts) */
  drawn: () => void;
  /** --allow-write flag: gates the trim-drag/marquee gestures + the edit overlays (main.ts EDIT) */
  EDIT: boolean;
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
  compToX: (t: CompT) => number;
  /** scroll only if the target is off-screen (transport dep + reseatAtSeam via a forwarder) */
  ensureVisible: (t: CompT) => void;
  /** navigation jump: select + center on comp-time t (transport dep via a forwarder) */
  jumpTo: (t: CompT) => void;
  /** pick the playable segment containing t, biased after a cut (reseatAtSeam via a forwarder) */
  segAtBiasAfter: (t: CompT) => number;
  /** refresh the #zoomval readout (source-lane dep via a forwarder) */
  updateZoomLabel: () => void;
  /** the last frame drawn (fold-frame.ts), null before the first */
  frame: () => FoldFrame | null;
  /** save the edge IX.drag holds, and pick it; `play`: then play across it */
  dropEdge: (play: boolean) => void;
  /** save the space IX.space holds; `pick`: and pick it; `play`: then play across it */
  dropSpace: (pick: boolean, play: boolean) => void;
  /** bring an instant into view, close enough in to see its edges */
  showEdge: (t: CompT) => void;
}

export function createFold(deps: FoldDeps): FoldWidget {
  const { startAt, audition, unfocusSrc, marquee, atSection, drawn, EDIT } = deps;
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
  const FOLDH = 260;
  /** smallest fold height (CSS px) the resize strip may set: the strips above the clips + a usable clip band */
  const FOLD_MIN = 160;
  /** the zoom a picked edge gets from further out than edges are drawn */
  const EDGE_PXPS = 80;
  // The layout and its maps are lib/fst/layout.ts; these read the settled view, never a trim's preview.
  const compToX=(t: CompT)=>layout.compToX(V,t);
  const segAtBiasAfter=(t: CompT)=>layout.segAtBiasAfter(V.segs,t);
  function showEdge(t: CompT){ if(V.pxps<WORD_MIN_PXPS){ V.pxps=EDGE_PXPS; document.querySelectorAll(".zoom").forEach(x=>x.classList.remove("on")); relayout(); V.scrollX=compToX(t)-A("#fold").clientWidth/2; clampScroll(); }
    ensureVisible(t); draw(); drawSrc(); }
  /** The zoom with all of it on screen: as far out as there is anything to see. */
  const fitAll=()=>layout.fitPxps(V.segs,V.collapse,A("#fold").clientWidth);
  function zoomTo(z: number,left: CompT,margin: number){ V.pxps=z; document.querySelectorAll(".zoom").forEach(x=>x.classList.remove("on"));
    relayout(); V.scrollX=layout.compToXClamped(V,left)-margin; clampScroll(); draw(); drawSrc(); }
  function showSection(i: number){ const s=V.sections[i], W=A("#fold").clientWidth; if(!s) return;
    unfocusSrc(); exec("aud.disarm"); SEL.edge=null; V.pick=null; PB.headC=s.t0;
    const idx=layout.segForJump(V.segs,s.t0); if(idx>=0) V.sel=idx;
    if(PB.going?.on==="comp") startAt(s.t0);
    zoomTo(Math.max(fitAll(),Math.min(260,W*0.94/Math.max(0.1,s.t1-s.t0))),s.t0,W*0.03); }
  // Post-edit reseats use this instead of unconditional centering: recentering moves EVERY
  // pixel on screen and costs the user their bearings, even when the seat was already in
  // view. If the target is comfortably visible, the viewport does not move at all; only an
  // off-screen (or edge-hugging) target scrolls, and then it centers. Explicit jumps
  // (lint rows, seek) keep their own centering — those are navigations, not edits.
  function ensureVisible(t: CompT){
    const W=A("#fold").clientWidth, px=compToX(t); if(px<0) return;
    const sx=px-V.scrollX; if(sx>=80&&sx<=W-80) return;
    V.scrollX=px-W/2; clampScroll();
  }
  function jumpTo(t: CompT){
    exec("aud.disarm");   // a goto/nav jump is a manual seek — back to the normal transport
    unfocusSrc();
    const idx=layout.segForJump(V.segs,t);
    if(idx>=0) V.sel=idx;
    PB.headC=t;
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
    V.pxps=z; document.querySelectorAll<HTMLElement>(".zoom").forEach(x=>x.classList.toggle("on",Number(x.dataset.z) === z));
    relayout(); V.scrollX=centerPx*f-W/2; clampScroll(); draw(); drawSrc();
  }
  // footer readout: top-lane and source-lane horizontal zoom (source locks to top unless focused)
  function updateZoomLabel(){ const zv=A("#zoomval"); if(!zv)return; const src=PB.srcFocus?PB.srcPxps:V.pxps;
    zv.textContent="top "+Math.round(V.pxps)+" · src "+Math.round(src)+" px/s"; }
  // jump from the Problems table: zoom both timelines in + center on the problem
  function jumpToProblem(t: CompT,tEnd?: number,arm?: boolean,finding?: LintRowLike){
    const W=A("#fold").clientWidth; SEL.edge=null;
    const listen=findingListen(t,tEnd,finding?.rule), end=listen.end;
    // A lint click ARMS the audition band on the finding's comp span, exactly — the band is
    // the whole play region (a point finding widens to ±AUD_ROLL inside aud.arm). The fold
    // highlight renders from it (probRange merged away — docs/audition-design.md).
    // arm===false is a NAVIGATE-ONLY jump (revert pre-jumps): a manual seek — disarm instead.
    if(arm===false){ exec("aud.disarm"); PB.headC=later(asComp(0),t); }
    // Arming parks the head at the band start, so the first Space plays it (aud-policy.ts says how
    // much context a finding gets, and whether it loops).
    else { exec("aud.arm",{c0:t,c1:end??t,source:"lint",finding,widen:listen.widen}); PB.audLoop=listen.loop; }
    const ctr = end!==null ? between(t,asComp(end)) : t;        // center on the gap, not its start
    // fit the range to ~60% of the view (clamped); point issues keep the deep preset
    V.pxps = end!==null ? Math.max(12, Math.min(260, W*0.6/(end-t))) : 260;
    document.querySelectorAll(".zoom").forEach(x=>x.classList.remove("on")); relayout();
    const idx=layout.segForJump(V.segs,t);
    if(idx>=0) V.sel=idx;
    // Head parking is aud.arm's job now (AT the band start, where the next Space plays) —
    // the selection/highlight (the armed band, V.sel, zoom+centering) stays ON the problem.
    const px=compToX(ctr); if(px>=0){ V.scrollX=px-W/2; clampScroll(); }
    draw();
    // source lane → focus + frame the matching source range (or zoom deep on a point)
    const s=V.segs[V.sel]; let srcT: RefT|null=null, srcEnd: RefT|null=null;
    if(s?.type==="kept"){ const map=(ct: CompT)=>later(s.sourceStart,earlier(s.sourceEnd,srcOf(layout.pieceIn(s),ct)));
      srcT=map(t);
      if(end!==null) srcEnd=map(asComp(end)); }
    else if(s&&isSourced(s)) srcT=between(s.sourceStart,s.sourceEnd);
    // Stay comp-locked: the unfocused source lane pans/zooms with the top lane
    // (playheads vertically aligned), so the site is framed WITHOUT taking srcFocus —
    // taking it here routed Space onto the bottom track after every lint-row click,
    // and the post-apply keep-restore made that stick. (unfocusSrc clears probSrcRange,
    // so drop focus first, then arm the band.)
    unfocusSrc();
    PR.probSrcRange = (srcT!=null&&srcEnd!=null&&srcEnd>srcT+0.02) ? [refAsSeq(srcT),refAsSeq(srcEnd)] : null;  // band on the source lane too
    if(srcT!=null) PB.srcHead=refAsSeq(srcT);   // a later deliberate click-to-focus starts at the site (comp→source hop already applied via map())
    drawSrc();
  }
  let lastFoldBucket=-1;   // last fold zoom bucket seen by relayout (fixed-grid queue-flush guard)
  function relayout(){
    // Fixed-grid tiles survive scroll AND same-bucket zoom, so only a genuine zoom-BUCKET change
    // strands the queued fetches (they were for the old bucket). A resize / scroll-driven relayout
    // keeps them — flushing there was the old viewport-key churn that caused the refetch storm.
    const fb=zoomBucket(V.pxps); if(fb!==lastFoldBucket){ clearFetchQueue(); lastFoldBucket=fb; }
    const laid=layout.layoutSegments(V.segs,V); V.layout=laid.layout; V.totalPx=laid.totalPx;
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
  const tiles=createTilePainter(scheduleDraw), getLabels=createLabels(()=>draw());
  const ink={ tiles, labels:(ref: string|undefined)=>getLabels("combined",ref) };
  function scheduleDraw(){ if(IX.drawPending)return; IX.drawPending=true; requestAnimationFrame(()=>{IX.drawPending=false;draw();}); }

  // ── a frame, then its paint ───────────────────────────────────────────────
  /** The last frame drawn: what the pointer handlers ask what is under them. */
  let frame: FoldFrame | null = null;
  function draw(){
    const c=A("#fold"); if(!c.width) return; const ctx=context2d(c);
    frame=foldFrame({ view:V, size:{w:c.width,h:c.height}, drag:IX.drag, hoverEdge:IX.hoverEdge, space:IX.space, hoverSpace:IX.hoverSpace, spot:IX.spot, pickedEdge:EDIT?SEL.edge:null, head:PB.headC,
      band:PB.audRange&&{range:PB.audRange,core:PB.audCoreC,loop:PB.audLoop}, markers:PR.markers, cursor:PR.probIdx,
      selection:SEL.foldSel, sections:V.sections, layers:PF.layerOn, edit:EDIT,
      measure:(font,text)=>{ ctx.font=font; return ctx.measureText(text).width; } });
    paintFold(ctx,frame,ink); atSection(frame.section); drawn();
    if(EDIT&&V.pxps>=WORD_MIN_PXPS&&(SEL.foldSel||SEL.laneSel)) marquee.place();
  }

  // ── inline editing — drag a kept clip's edge to TRIM (op 1). Only active with --allow-write.
  // Like Descript: edge handles + ew-resize cursor, word-boundary snap, the trimmed span greyed
  // (not vanished), visible undo. The commit dispatches exec("edit.trim", …), handled in
  // edits-controller.ts.
  // Which edge is client/fold-frame.ts; how far and where to is client/trim-drag.ts.
  function clientContentX(e: MouseEvent){ const rect=A("#fold").getBoundingClientRect(); return (e.clientX-rect.left)+V.scrollX; }
  function winDragMove(e: MouseEvent){ const d=IX.drag&&seated(V.segs,IX.drag); if(!d)return;
    IX.drag={...d,previewSrc:dragSource(V,d,clientContentX(e),e.altKey)}; draw(); }   // ⌥ = free drag, no word snap
  function winDragUp(){ window.removeEventListener("mousemove",winDragMove); window.removeEventListener("mouseup",winDragUp); dropEdge(false); }
  function dropEdge(play: boolean){ const held=IX.drag; IX.drag=null; A("#fold").style.cursor=""; if(!held)return;
    foldClicks.released();   // let go past the edge's limit, the pointer is over another clip
    const d=seated(V.segs,held);
    if(!d){ showHint("that clip is no longer in the timeline",true); draw(); return; }
    const s=keptAt(V.segs,d.segIdx), orig=d.edge==="start"?s.sourceStart:s.sourceEnd;
    if(Math.abs(d.previewSrc-orig)<0.02){ exec("edge.pick",{tauId:d.tauId,edge:d.edge}); if(play) exec("play.toggle"); return; }   // a click: pick it
    if(atTrimFloor(s,d.edge,d.previewSrc)){ exec("edit.removeClip",{tauId:s.tauId}); return; }
    SEL.edge={tauId:d.tauId,edge:d.edge};
    const t=d.edge==="start"?s.outStart:outOf(layout.pieceIn(s),d.previewSrc);   // a start edge leaves its clip where it is
    // The trim COMMIT (optimistic/round-trip write) lives in edits-controller.ts — dispatch it
    // through the command table. orig rides along for the extended/trimmed message + direction.
    exec("edit.trim",{tauId:d.tauId,edge:d.edge,toSrcTime:d.previewSrc,orig,speed:s.speed,listen:{t,play}}); }

  // ── the space between two clips: an end of it dragged, or the middle of a cut pulled apart. The same shape as
  // the trim: a preview in IX.space, saved on release. Its arithmetic is client/space-drag.ts.
  let spacePress: { grip: SpaceGrip; startX: number } | null = null;
  function spaceMove(e: MouseEvent){ if(!spacePress) return;
    IX.space=dragSpace(spacePress.grip,clientContentX(e)-spacePress.startX,V.pxps); draw(); }
  function spaceUp(){ window.removeEventListener("mousemove",spaceMove); window.removeEventListener("mouseup",spaceUp); spacePress=null; IX.hoverSpace=null; A("#fold").style.cursor="";
    const held=IX.space; foldClicks.released();
    if(held?.seconds===held?.was){ IX.space=null; if(held) pickSpace(held); return; }   // a click, or put back
    dropSpace(true,false); }
  /** A click on an end of a space picks it; on the middle of a cut, the cut. */
  function pickSpace({at}: SpaceGrip){ const gap=spaceNow(V.segs,at);
    if(gap){ SEL.edge=null; V.pick=gap.tauId; V.sel=V.segs.indexOf(gap); draw(); drawSrc(); return; }
    const i=V.segs.findIndex((s,segIdx)=>s.type==="kept"&&(b=>!!b&&sameSpace(b,at))(spaceBeside(V.segs,{segIdx,edge:"end"}))), s=V.segs[i];
    if(s?.type==="kept") exec("edge.pick",{tauId:s.tauId,edge:"end"}); else draw(); }
  function dropSpace(pick: boolean,play: boolean){ const held=IX.space; IX.space=null; if(!held) return;
    if(held.seconds===held.was){ draw(); if(play) exec("play.toggle"); return; }
    // the preview held the far end still, so the lane stays where it is on screen
    if(held.side==="start") V.scrollX=Math.max(0,V.scrollX+(held.seconds-held.was)*V.pxps);
    exec("edit.space",{at:held.at,was:held.was,seconds:held.seconds,pick,play}); }

  // ── audition gutter (docs/audition-design.md Part 1, slice 4) — the thin ruler strip at
  // the top of the fold lane arms the audition range BY HAND: drag = new range, grab an
  // armed edge = resize. AUDITION-ONLY: it never deletes or edits anything (delete-range
  // keeps its own marquee gesture on the clip body), so it is NOT gated on EDIT.
  let gutterDrag: { mode: "new" | "t0" | "t1"; anchor: number; startX: number; armed: boolean } | null = null;

  const at=(e: MouseEvent)=>pointIn(A("#fold"),e);
  /** Click anywhere in the overview → centre the fold there. The strip maps the whole
   *  composition across the canvas, so this is content-space scrolling, not a seek: the
   *  playhead does not move, only the window. */
  function overviewScroll(px: number){ V.scrollX=px-A("#fold").clientWidth/2; clampScroll(); draw(); drawSrc(); }
  function gutterMove(e: MouseEvent){ if(!gutterDrag) return;
    const cx=clientContentX(e);
    if(!gutterDrag.armed){ if(Math.abs(cx-gutterDrag.startX)<4) return; gutterDrag.armed=true; }
    const t=layout.xToCompHeld(V,cx);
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
    foldClicks.released();
    // a sub-threshold new drag arms nothing; an accidental sliver disarms (SEL_MIN parity)
    if(d.armed&&d.mode==="new"&&PB.audRange&&PB.audRange[1]-PB.audRange[0]<SEL_MIN) exec("aud.disarm");
    draw(); }

  /** The pointer over each target. A trim edge shows its own wherever it is under the pointer. */
  const CURSOR: Record<FoldTarget["kind"],string>={ overview:"pointer", section:"pointer", flag:"pointer", markerLane:"", bandEdge:"ew-resize", gutter:"crosshair",
    remove:"pointer", selectionEdge:"", trim:"ew-resize", space:"col-resize", clip:"", empty:"" };
  const inStrips=(t: FoldTarget)=>t.kind==="overview"||t.kind==="flag"||t.kind==="markerLane"||t.kind==="bandEdge"||t.kind==="gutter";
  function hover(e: MouseEvent){ if(!frame||IX.drag||IX.space) return;
    const {x,y}=at(e), hit=foldHitAt(frame,x,y), c=A("#fold"), over=hit.kind==="overview"?hit.section:hit.kind==="section"?hit.i:undefined;
    exec("section.tip",over===undefined?null:{i:over,x:e.clientX,y:c.getBoundingClientRect().top+(hit.kind==="overview"?OVERB/DPR+6:y/DPR+18)});
    if(EDIT) c.title=hoverText(hit);
    if(!EDIT||inStrips(hit)||hit.kind==="remove"){ if(!gutterDrag&&!IX.selDrag) c.style.cursor=CURSOR[hit.kind]; return; }
    const h=trimEdgeAt(frame,x,y), was=IX.hoverEdge, g=hit.kind==="space"?spaceGripAt(frame,x,y):null, had=IX.hoverSpace;
    c.style.cursor=h?"ew-resize":CURSOR[hit.kind];
    const same=g&&had ? sameSpace(g.at,had.at)&&g.side===had.side : g===had;
    if(h?.segIdx!==was?.segIdx||h?.edge!==was?.edge||!same){ IX.hoverEdge=h; IX.hoverSpace=g; draw(); } }
  /** What the thing under the pointer is for, where that is not plain from the look of it. */
  function hoverText(hit: FoldTarget): string {
    if(hit.kind==="space") return "gap" in hit.at?"drag to make this space longer or shorter; to nothing takes it out. It plays the quiet of the tape beside it, if that can be heard":"drag right to put space between these clips";
    if(hit.kind!=="clip") return "";
    if(hit.sped) return SPED_WHY;   // why nothing on it can be grabbed
    const s=frame?.view.segs[hit.segIdx];
    return s?.type==="silence"?(s.outEnd-s.outStart).toFixed(2)+" s of space: drag an end, or click it and press ⌫ to take it out":""; }

  /** Follow the pointer with `move` until the button comes up, then `up`. */
  function follow(move: (e: MouseEvent)=>void,up: ()=>void){ window.addEventListener("mousemove",move); window.addEventListener("mouseup",up); }

  function press(e: MouseEvent){ if(!frame||e.button!==0||e.ctrlKey) return;   // those open a menu (widgets/cut-menu.ts)
    const {x,y}=at(e), hit=foldHitAt(frame,x,y), startX=clientContentX(e), canEdit=EDIT&&!SY.frozen;
    if(!inStrips(hit)&&hit.kind!=="trim"&&hit.kind!=="space") SEL.edge=null;
    if(e.shiftKey&&!inStrips(hit)){ if(!canEdit) return; e.preventDefault();
      if(frame.view.pxps<WORD_MIN_PXPS){ foldClicks.pressed(); showHint(TOO_FAR_OUT,true); return; }
      marquee.extend(e,{kind:"fold"},PB.headC,timeHeldAt(frame,x)); return; }
    switch(hit.kind){
      // A click selects that finding in the panel, through the command a row click fires, so
      // selection, scroll-into-view and arming are the same from the list and the timeline.
      case "flag": e.preventDefault(); e.stopPropagation(); foldClicks.pressed(); exec("problems.jump",hit.nav); return;
      case "markerLane": return;
      case "section": e.preventDefault(); foldClicks.pressed(); showSection(hit.i); return;
      case "overview": { e.preventDefault(); e.stopPropagation(); foldClicks.pressed();
        if(hit.section!==undefined&&V.totalPx<=A("#fold").clientWidth+1){ showSection(hit.section); return; }   // all of it is on screen: nowhere to scroll
        overviewScroll(hit.px);
        const mv=(ev: MouseEvent)=>{ if(frame) overviewScroll(overviewPx(frame,at(ev).x)); };
        const up=()=>{ window.removeEventListener("mousemove",mv); window.removeEventListener("mouseup",up); };
        follow(mv,up); return; }
      // The gutter arms listening, never an edit, so it works read-only and while frozen.
      case "bandEdge": case "gutter": { e.preventDefault(); const anchor=layout.xToCompHeld(V,startX);
        gutterDrag=hit.kind==="bandEdge"?{mode:hit.end,anchor,startX,armed:true}:{mode:"new",anchor,startX,armed:false};
        follow(gutterMove,gutterUp); return; }
      // Another gesture may have unpicked the clip since the frame was drawn.
      case "remove": if(!canEdit) return; e.preventDefault(); foldClicks.pressed();
        if(hit.tauId===V.pick){ V.pick=null; exec("edit.removeClip",{tauId:hit.tauId}); } return;
      case "selectionEdge": if(!canEdit) return; e.preventDefault();
        marquee.begin(e,{kind:"fold"},hit.fixed,true); return;
      case "trim": { if(!canEdit) return; e.preventDefault(); const {segIdx,edge,tauId}=hit;
        IX.drag={tauId,edge,segIdx,previewSrc:hit.at}; IX.hoverEdge={segIdx,edge}; follow(winDragMove,winDragUp); return; }
      case "space": { if(!canEdit) return; e.preventDefault(); const {at: where,was,side}=hit, grip={at:where,was,side};
        spacePress={grip,startX}; IX.space={...grip,seconds:was}; IX.hoverSpace=grip; IX.hoverEdge=null; follow(spaceMove,spaceUp); return; }
      // clip body: arm a marquee — becomes a selection after 4px of movement, else a plain click
      // (seek). Same zoom gate as the trim handles: further out it would not be drawn.
      case "clip": case "empty": if(!canEdit||frame.view.pxps<WORD_MIN_PXPS) return;
        if(hit.kind==="clip"&&hit.sped){ marquee.clear(); return; }   // the click still seeks
        marquee.begin(e,{kind:"fold"},timeHeldAt(frame,x),false);
    } }

  function click(e: MouseEvent){ if(foldClicks.claimed()||!frame) return;   // a gesture that ended here, not a seek
    const {x,y}=at(e), hit=foldHitAt(frame,x,y);
    if(hit.kind==="gutter"||hit.kind==="bandEdge") return;   // audition-only — never a seek or a disarm
    if(hit.kind==="trim"||hit.kind==="space") return;   // a handle, not the clip body
    unfocusSrc(); exec("aud.disarm"); PR.probSrcRange=null;
    V.pick=null;   // a click picks the clip under it, or (off every clip) nothing
    const on=segmentAt(frame,x);
    if(!on){ draw(); return; }
    const s=frame.view.segs[on.segIdx]; V.sel=on.segIdx;
    if(EDIT&&(s.type==="silence"||s.type==="kept"&&s.tauId&&!isSped(s))) V.pick=s.tauId;
    PB.headC=on.comp; if(PB.going?.on==="comp") startAt(on.comp); draw(); drawSrc(); marquee.place(); }

  const widget: Widget = {
    id: "fold",
    // Fold-lane DOM wiring lives here at mount (moved verbatim from main.ts): the zoom buttons,
    // the #fold wheel (zoom/pan), the click (seek + source relock), the
    // dblclick (audition), and the EDIT-only hover/mousedown gestures (trim edge drag + marquee).
    // drawSrc arrives via the sanctioned Ctx handle; startAt/audition/unfocusSrc via deps.
    mount(ctx: Ctx){
      drawSrc = ctx.drawSrc;   // capture the sanctioned source-lane repaint handle
      document.querySelectorAll<HTMLElement>(".zoom").forEach(b=>b.onclick=()=>setZoom(Number(b.dataset.z)));
      A("#fold").addEventListener("wheel",(e: WheelEvent)=>{ e.preventDefault();
        if(e.shiftKey||e.ctrlKey||e.metaKey){
          const rect=A("#fold").getBoundingClientRect(); const cssX=e.clientX-rect.left; const contentPx=V.scrollX+cssX;
          const np=Math.max(Math.min(2,fitAll()),Math.min(6000,V.pxps*zoomFactor(e))); const f=np/V.pxps; V.pxps=np;
          document.querySelectorAll(".zoom").forEach(x=>x.classList.remove("on"));
          relayout(); V.scrollX=contentPx*f-cssX; clampScroll(); draw(); drawSrc();
        } else { V.scrollX+=(Math.abs(e.deltaX)>Math.abs(e.deltaY)?e.deltaX:e.deltaY); clampScroll(); draw(); drawSrc(); }
        if(IX.drag) winDragMove(e);   // the lane moved under a held edge
        spaceMove(e);
      },{passive:false});
      const c=A("#fold");
      c.addEventListener("click",click);
      c.addEventListener("dblclick",(e)=>{ if(!frame) return; const on=segmentAt(frame,at(e).x), s=on&&frame.view.segs[on.segIdx];
        if(s&&isSourced(s)) audition(s.sourceStart,s.sourceEnd,s.sourceId); });
      c.addEventListener("mousemove",hover);
      c.addEventListener("mouseleave",()=>exec("section.tip",null));
      c.addEventListener("mousedown",press);
    },
    commands: [
      // fold.showRange — the old jumpToProblem, now owned here (problems.ts execs it with a ShowRangeArg).
      { id:"fold.showRange", run(arg){ jumpToProblem(arg.t,arg.tEnd,arg.arm,arg.finding); } },
      { id:"fold.showSection", run:showSection },
      { id:"fold.showAll", run(){ zoomTo(fitAll(),asComp(0),0); } },
      // Repaint after problems.ts republishes PR.markers (a relint, a filter/sort change).
      // A command, not an import: widgets never reach into each other.
      { id:"fold.repaint", run(){ scheduleDraw(); } },
    ],
  };
  return { widget, draw, relayout, clampScroll, compToX, ensureVisible, jumpTo,
    segAtBiasAfter,
    updateZoomLabel, frame: ()=>frame, dropEdge, dropSpace, showEdge };
}
