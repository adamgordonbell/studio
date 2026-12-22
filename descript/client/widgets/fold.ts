// client/widgets/fold.ts — the fold lane: the composition with its cuts folded in (#fold).
//
// Owns the lane's camera (zoom, scroll, jumps), its painting, and its pointer gestures: seek, the
// clip-edge trim, the marquee (and the source lane's, which shares its handlers), the audition
// gutter, the marker strip and the whole-episode overview.
//
// A draw computes a frame from the store (client/fold-frame.ts) and paints it (fold-paint.ts). The
// pointer handlers ask that frame what is under them, one switch per gesture. The arithmetic is in
// modules that run in node: those two, lib/fst/layout.ts (where segments sit) and
// client/trim-drag.ts (a dragged edge).
//
// In: the store's slices, and FoldDeps. Out: pixels, camera and selection writes to the store, and
// edits, which it only ever dispatches (exec "edit.trim", "edit.removeClip", "sel.deleteOrSilence").
// It never imports another widget; main.ts wires what crosses.

import { store, type LintRowLike } from "../store.js";
import { asComp, asSeq } from "../time.js";
import { exec, type Widget, type Ctx } from "../registry.js";
import { clearFetchQueue, zoomBucket } from "../peaks.js";
import { createTilePainter } from "../tile-painter.js";
import { createLabels } from "../label-painter.js";
import { DPR, WORD_MIN_PXPS } from "../paint.js";
import { foldFrame, foldHitAt, overviewPx, segmentAt, timeHeldAt, trimEdgeAt, type FoldFrame, type FoldTarget } from "../fold-frame.js";
import { paintFold } from "../fold-paint.js";
import { fmt } from "../util.js";
import { A } from "../dom.js";
import type { TrackRefId } from "../../lib/id-types.js";
import { foldClicks, srcClicks } from "../click-guard.js";
import { findingListen } from "../aud-policy.js";
import * as layout from "../../lib/fst/layout.js";
import { atTrimFloor, dragSource } from "../trim-drag.js";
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
  compToX: (t: number) => number;
  /** scroll only if the target is off-screen (transport dep + reseatAtSeam via a forwarder) */
  ensureVisible: (t: number) => void;
  /** navigation jump: select + center on comp-time t (transport dep via a forwarder) */
  jumpTo: (t: number) => void;
  /** pick the playable segment containing t, biased after a cut (reseatAtSeam via a forwarder) */
  segAtBiasAfter: (t: number) => number;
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
  const { startAt, audition, unfocusSrc, laneInfo, EDIT } = deps;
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
  // The layout and its maps are lib/fst/layout.ts; these read the settled view, never a trim's preview.
  const compToX=(t: number)=>layout.compToX(V,t);
  const segAtBiasAfter=(t: number)=>layout.segAtBiasAfter(V.segs,t);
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
    const idx=layout.segForJump(V.segs,t);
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
  function jumpToProblem(t: number,tEnd?: number,arm?: boolean,finding?: LintRowLike){
    const W=A("#fold").clientWidth;
    const listen=findingListen(t,tEnd,finding?.rule), end=listen.end;
    // A lint click ARMS the audition band on the finding's comp span, exactly — the band is
    // the whole play region (a point finding widens to ±AUD_ROLL inside aud.arm). The fold
    // highlight renders from it (probRange merged away — docs/audition-design.md).
    // arm===false is a NAVIGATE-ONLY jump (revert pre-jumps): a manual seek — disarm instead.
    if(arm===false){ exec("aud.disarm"); PB.headC=asComp(Math.max(0,t)); }
    // Arming parks the head at the band start, so the first Space plays it (aud-policy.ts says how
    // much context a finding gets, and whether it loops).
    else { exec("aud.arm",{c0:t,c1:end??t,source:"lint",finding,widen:listen.widen}); PB.audLoop=listen.loop; }
    const ctr = end!==null ? (t+end)/2 : t;        // center on the gap, not its start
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
    const s=V.segs[V.sel]; let srcT: number|null=null, srcEnd: number|null=null;
    if(s&&s.sourceStart!=null){ const map=(ct: number)=>Math.max(s.sourceStart!,Math.min(s.sourceEnd!,s.sourceStart!+(ct-s.outStart!)));
      srcT=(s.outStart!=null)?map(t):(s.sourceStart+s.sourceEnd!)/2;
      if(end!==null&&s.outStart!=null) srcEnd=map(end); }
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
    const c=A("#fold") as HTMLCanvasElement; if(!c.width) return; const ctx=c.getContext("2d")!;
    frame=foldFrame({ view:V, size:{w:c.width,h:c.height}, drag:IX.drag, hoverEdge:IX.hoverEdge, head:PB.headC,
      band:PB.audRange&&{range:PB.audRange,core:PB.audCoreC,loop:PB.audLoop}, markers:PR.markers, cursor:PR.probIdx,
      selection:SEL.foldSel, layers:PF.layerOn, edit:EDIT,
      measure:(font,text)=>{ ctx.font=font; return ctx.measureText(text).width; } });
    paintFold(ctx,frame,ink);
    if(EDIT&&V.pxps>=WORD_MIN_PXPS&&(SEL.foldSel||SEL.laneSel)) updateSelBar();
  }

  // ── inline editing — drag a kept clip's edge to TRIM (op 1). Only active with --allow-write.
  // Like Descript: edge handles + ew-resize cursor, word-boundary snap, the trimmed span greyed
  // (not vanished), visible undo. The commit dispatches exec("edit.trim", …), handled in
  // edits-controller.ts.
  // Which edge is client/fold-frame.ts; how far and where to is client/trim-drag.ts.
  function clientContentX(e: MouseEvent){ const rect=A("#fold").getBoundingClientRect(); return (e.clientX-rect.left)+V.scrollX; }
  function winDragMove(e: MouseEvent){ if(!IX.drag)return;
    IX.drag.previewSrc=dragSource(V,IX.drag,clientContentX(e),e.altKey); draw(); }   // ⌥ = free drag, no word snap
  function winDragUp(){ window.removeEventListener("mousemove",winDragMove); window.removeEventListener("mouseup",winDragUp);
    const d=IX.drag; IX.drag=null; A("#fold").style.cursor=""; if(!d)return;
    foldClicks.released();   // let go past the edge's limit, the pointer is over another clip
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
  function clearSel(){ if(!SEL.foldSel&&!SEL.laneSel)return; SEL.foldSel=null; SEL.laneSel=null; updateSelBar(); draw(); drawSrc(); }
  /** `t`, held on the near side of a sped clip a selection from `from` would run into. */
  function heldAt(spans: [number, number][],from: number,t: number){ const r=roomAround(spans,from); return r?Math.max(r[0],Math.min(r[1],t)):from; }
  function selMove(e: MouseEvent){ if(!IX.selDrag)return;
    if(IX.selDrag.kind==="fold"){ const cx=clientContentX(e);
      if(!IX.selDrag.armed){ if(Math.abs(cx-IX.selDrag.startX)<4)return; IX.selDrag.armed=true; }
      const m=IX.selDrag.mode, t=heldAt(spedInComp(V.segs),m==="new"?IX.selDrag.anchor!:SEL.foldSel![m==="t0"?"t1":"t0"],layout.xToCompHeld(V,cx));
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
    if(d.kind==="fold"){ foldClicks.released();
      if(SEL.foldSel&&SEL.foldSel.t1-SEL.foldSel.t0<SEL_MIN)SEL.foldSel=null; draw(); }
    else{ srcClicks.released();
      if(SEL.laneSel&&SEL.laneSel.s1-SEL.laneSel.s0<SEL_MIN)SEL.laneSel=null; drawSrc(); }
    updateSelBar(); }
  const selbar=document.createElement("div"); selbar.id="selbar"; selbar.style.display="none"; document.body.appendChild(selbar);
  function selBtn(label: string,cls: string,fn: ()=>void){ const b=document.createElement("button"); if(cls)b.className=cls; b.textContent=label; b.onmousedown=function(e){e.preventDefault();}; b.onclick=fn; return b; }
  function updateSelBar(){
    // A clicked clip is removed with its corner ✕ (drawn on the canvas, see fold-paint.ts) or ⌫ —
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

  /** The pointer in canvas px, as a frame measures. */
  const at=(e: MouseEvent)=>{ const r=A("#fold").getBoundingClientRect(); return {x:(e.clientX-r.left)*DPR,y:(e.clientY-r.top)*DPR}; };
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
  const CURSOR: Record<FoldTarget["kind"],string>={ overview:"pointer", flag:"pointer", markerLane:"", bandEdge:"ew-resize", gutter:"crosshair",
    remove:"pointer", selectionEdge:"", trim:"ew-resize", clip:"", empty:"" };
  const inStrips=(t: FoldTarget)=>t.kind==="overview"||t.kind==="flag"||t.kind==="markerLane"||t.kind==="bandEdge"||t.kind==="gutter";
  function hover(e: MouseEvent){ if(!frame||IX.drag) return;
    const {x,y}=at(e), hit=foldHitAt(frame,x,y), c=A("#fold");
    if(EDIT) c.title=hit.kind==="clip"&&hit.sped?SPED_WHY:"";   // why nothing on it can be grabbed
    if(!EDIT||inStrips(hit)||hit.kind==="remove"){ if(!gutterDrag&&!IX.selDrag) c.style.cursor=CURSOR[hit.kind]; return; }
    const h=trimEdgeAt(frame,x,y), was=IX.hoverEdge;
    c.style.cursor=h?"ew-resize":CURSOR[hit.kind];
    if(h?.segIdx!==was?.segIdx||h?.edge!==was?.edge){ IX.hoverEdge=h; draw(); } }

  /** Follow the pointer with `move` until the button comes up, then `up`. */
  function follow(move: (e: MouseEvent)=>void,up: ()=>void){ window.addEventListener("mousemove",move); window.addEventListener("mouseup",up); }
  function press(e: MouseEvent){ if(!frame) return;
    const {x,y}=at(e), hit=foldHitAt(frame,x,y), startX=clientContentX(e), canEdit=EDIT&&!SY.frozen;
    switch(hit.kind){
      // A click selects that finding in the panel, through the command a row click fires, so
      // selection, scroll-into-view and arming are the same from the list and the timeline.
      case "flag": e.preventDefault(); e.stopPropagation(); foldClicks.pressed(); exec("problems.jump",hit.nav); return;
      case "markerLane": return;
      case "overview": { e.preventDefault(); e.stopPropagation(); foldClicks.pressed(); overviewScroll(hit.px);
        const mv=(ev: MouseEvent)=>overviewScroll(overviewPx(frame!,at(ev).x));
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
        IX.selDrag={kind:"fold",mode:hit.end,armed:true,startX}; follow(selMove,selUp); return;
      case "trim": { if(!canEdit) return; e.preventDefault(); const {segIdx,edge,tauId}=hit;
        IX.drag={tauId,edge,segIdx,previewSrc:hit.at}; IX.hoverEdge={segIdx,edge}; follow(winDragMove,winDragUp); return; }
      // clip body: arm a marquee — becomes a selection after 4px of movement, else a plain click
      // (seek). Same zoom gate as the trim handles: further out it would not be drawn.
      case "clip": case "empty": if(!canEdit||frame.view.pxps<WORD_MIN_PXPS) return;
        if(hit.kind==="clip"&&hit.sped){ clearSel(); return; }   // the click still seeks
        IX.selDrag={kind:"fold",mode:"new",anchor:timeHeldAt(frame,x),armed:false,startX}; follow(selMove,selUp);
    } }

  function click(e: MouseEvent){ if(foldClicks.claimed()||!frame) return;   // a gesture that ended here, not a seek
    const {x,y}=at(e), hit=foldHitAt(frame,x,y);
    if(hit.kind==="gutter"||hit.kind==="bandEdge") return;   // audition-only — never a seek or a disarm
    if(hit.kind==="trim") return;   // a handle, not the clip body
    unfocusSrc(); exec("aud.disarm"); PR.probSrcRange=null;
    V.pick=null;   // a click picks the clip under it, or (off every clip) nothing
    const on=segmentAt(frame,x);
    if(!on){ draw(); return; }
    const s=frame.view.segs[on.segIdx]; V.sel=on.segIdx;
    if(EDIT&&s.type==="kept"&&s.tauId&&!isSped(s)) V.pick=s.tauId;
    PB.headC=asComp(on.comp); if(PB.playing) startAt(on.comp); draw(); drawSrc(); updateSelBar(); }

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
      const c=A("#fold") as HTMLCanvasElement;
      c.addEventListener("click",click);
      c.addEventListener("dblclick",(e)=>{ const on=frame&&segmentAt(frame,at(e).x), s=on&&frame!.view.segs[on.segIdx];
        if(s&&s.sourceStart!==undefined&&s.sourceEnd!==undefined) audition(s.sourceStart,s.sourceEnd,s.sourceId); });
      c.addEventListener("mousemove",hover);
      c.addEventListener("mousedown",press);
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
    segAtBiasAfter,
    updateZoomLabel, updateSelBar, selMove, selUp, clearSel };
}
