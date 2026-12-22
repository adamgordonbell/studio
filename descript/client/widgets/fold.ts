// client/widgets/fold.ts — the fold lane: the composition with its cuts folded in (#fold).
//
// Owns the lane's camera (zoom, scroll, jumps), its painting, and its pointer gestures: seek, the
// clip-edge trim, the marquee (and the source lane's, which shares its handlers), the audition
// gutter, the marker strip and the whole-episode overview.
//
// The arithmetic is elsewhere, in modules that run in node: lib/fst/layout.ts (where segments
// sit), client/trim-drag.ts (a dragged edge). Waveforms and labels are painted by
// client/tile-painter.ts and client/label-painter.ts.
//
// In: the store's slices, and FoldDeps. Out: pixels, camera and selection writes to the store, and
// edits, which it only ever dispatches (exec "edit.trim", "edit.removeClip", "sel.deleteOrSilence").
// It never imports another widget; main.ts wires what crosses.

import { store, type SegLike, type LintRowLike } from "../store.js";
import { asComp, asSeq } from "../time.js";
import { exec, type Widget, type Ctx } from "../registry.js";
import { clearFetchQueue, zoomBucket } from "../peaks.js";
import { createTilePainter } from "../tile-painter.js";
import { createLabels, drawLabels } from "../label-painter.js";
import { LON } from "../layers.js";
import { COL, DPR, RAWCOL, WORD_MIN_PXPS } from "../paint.js";
import { fmt, fmtR, fmtDur, niceStep, rangeIn } from "../util.js";
import { A } from "../dom.js";
import type { TrackRefId } from "../../lib/id-types.js";
import * as layout from "../../lib/fst/layout.js";
import { atTrimFloor, dragPreview, dragSource, edgeCands, handleHalf, HANDLE_PX, outwardGapIdx, pickEdge } from "../trim-drag.js";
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
  // [lo,hi) indices of V.words with start-time in [a,b) — the fold word overlay range (rangeIn dep).
  function wordRange(a: number,b: number){ return rangeIn(V.words,a,b); }

  // The layout and its maps are lib/fst/layout.ts; these read the current view (during a trim
  // drag, the previewed one: see draw).
  const compToX=(t: number)=>layout.compToX(V,t);
  const compToXClamped=(t: number)=>layout.compToXClamped(V,t);
  const xToComp=(px: number)=>layout.xToComp(V,px)??PB.headC;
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
  function scheduleDraw(){ if(IX.drawPending)return; IX.drawPending=true; requestAnimationFrame(()=>{IX.drawPending=false;draw();}); }

  // Visible slice of a clip in DEVICE px + the source sub-range it maps to. The tile painter fills the one from the other.
  function visWin(s: SegLike,L: {x:number;w:number},W: number){ const X=(L.x-V.scrollX)*DPR, Wd=L.w*DPR;
    const vx0=Math.max(X,0), vx1=Math.min(X+Wd,W); if(vx1<=vx0||Wd<=0)return null;
    const span=s.sourceEnd!-s.sourceStart!;
    const ss0=s.sourceStart!+((vx0-X)/Wd)*span, ss1=s.sourceStart!+((vx1-X)/Wd)*span;
    return {vx0, w:vx1-vx0, ss0, ss1}; }

  // ── live trim-drag preview ────────────────────────────────────────────────
  // Only drawing sees the previewed view: every pointer map stays on the settled one.
  function draw(){
    const pv=IX.drag&&dragPreview(V,IX.drag,IX.drag.previewSrc);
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
      const p=tiles.peak(s.type==="kept"?"b":"p",{ref:s.sourceId||"",track:"",bucket:foldBucket},v.ss0,v.ss1); if(p>pk)pk=p; }
    const gain=pk>0?Math.min(1/pk,8):1;
    for(let i=0;i<V.segs.length;i++){
      const s=V.segs[i],L=V.layout[i]; const X=(L.x-V.scrollX)*DPR,Wd=L.w*DPR; if(X+Wd<0||X>W)continue;
      if(s.type==="silence"){
        ctx.fillStyle="#2a2014"; ctx.fillRect(X,RB,Math.max(3,Wd),H-RB-4);
        ctx.fillStyle=COL.silence; ctx.fillRect(X,(H+RB)/2-1,Math.max(3,Wd),3);
        if(Wd>44){ctx.fillStyle=COL.silence;ctx.font="15px sans-serif";ctx.textAlign="center";ctx.fillText("silence",X+Wd/2,RB+20);ctx.textAlign="left";}
      } else if(s.type==="kept"||s.type==="visible-cut"){
        const v=visWin(s,L,W), src={ref:s.sourceId||"",track:"",bucket:foldBucket};
        if(s.type==="kept"){
          if(v) tiles.blend(ctx,src,v.ss0,v.ss1,{x:v.vx0,w:v.w,y:RB+6,h:H-RB-16},gain);
        } else {
          ctx.fillStyle="#15171d"; ctx.fillRect(X,RB,Wd,H-RB-4);
          if(v) tiles.wave(ctx,"p",src,v.ss0,v.ss1,{x:v.vx0,w:v.w,y:RB+6,h:H-RB-16},COL.cut,gain);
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
            drawLabels(ctx,"fold",td.labels,{xOf:(t)=>X+(t-s.sourceStart!)/sp*Wd,from:s.sourceStart!,to:s.sourceEnd!,y0:RB+6,y1:H-30});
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

  // ── inline editing — drag a kept clip's edge to TRIM (op 1). Only active with --allow-write.
  // Like Descript: edge handles + ew-resize cursor, word-boundary snap, the trimmed span greyed
  // (not vanished), visible undo. The commit dispatches exec("edit.trim", …), handled in
  // edits-controller.ts.
  // Which edge, how far and where to is client/trim-drag.ts; here are the gates and the pointer.
  const edgeCandsAt=(cx: number)=>!EDIT||V.pxps<WORD_MIN_PXPS?[]:edgeCands(V,cx);
  const eTopHalf=(e: MouseEvent)=>{ const c=A("#fold"); return (e.clientY-c.getBoundingClientRect().top)*DPR < (RB+c.height)/2; };
  function clientContentX(e: MouseEvent){ const rect=A("#fold").getBoundingClientRect(); return (e.clientX-rect.left)+V.scrollX; }
  function winDragMove(e: MouseEvent){ if(!IX.drag)return;
    IX.drag.previewSrc=dragSource(V,IX.drag,clientContentX(e),e.altKey); draw(); }   // ⌥ = free drag, no word snap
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
    gutterGuard=true; setTimeout(()=>{ gutterGuard=false; },0);
    // a sub-threshold new drag arms nothing; an accidental sliver disarms (SEL_MIN parity)
    if(d.armed&&d.mode==="new"&&PB.audRange&&PB.audRange[1]-PB.audRange[0]<SEL_MIN) exec("aud.disarm");
    draw(); }

  // edge-drag overlay: handles on every kept clip edge + the live trim preview
  function drawEditOverlay(ctx: CanvasRenderingContext2D,W: number,H: number){ if(!EDIT||V.pxps<WORD_MIN_PXPS) return;
    const midY=(RB+H)/2;
    for(let i=0;i<V.segs.length;i++){ const s=V.segs[i]; if(s.type!=="kept"||isSped(s))continue;
      for(const edge of ["start","end"] as const){ const X=(layout.edgeX(V.layout,i,edge)-V.scrollX)*DPR; if(X<-4||X>W+4)continue;
        const hot=IX.hoverEdge&&IX.hoverEdge.segIdx===i&&IX.hoverEdge.edge===edge;
        // coincident seam → the end handle owns the TOP half, the start handle the BOTTOM
        // half (matches pickEdge's pointer-half rule); isolated edges stay full height.
        const half=handleHalf(V,i,edge);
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
      const gj=out?outwardGapIdx(V,IX.drag.segIdx,IX.drag.edge):null;
      const mi=gj!=null?gj:IX.drag.segIdx; const m=V.segs[mi],ML=V.layout[mi]; const sp=Math.max(1e-6,m.sourceEnd!-m.sourceStart!);
      const X=(ML.x+(IX.drag.previewSrc-m.sourceStart!)/sp*ML.w-V.scrollX)*DPR; const EX=(layout.edgeX(V.layout,IX.drag.segIdx,IX.drag.edge)-V.scrollX)*DPR;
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
        if(edgeCandsAt(px).length)return;   // clicked a trim handle, not the clip body — don't seek
        unfocusSrc(); exec("aud.disarm"); PR.probSrcRange=null;
        if(pickDelGuard){ pickDelGuard=false; return; }   // the ✕ was clicked — not a seek
        V.pick=null;   // a click picks the clip under it, or (off every clip) nothing
        const i=layout.segAtX(V.layout,px); if(i>=0){ V.sel=i; const s=V.segs[i]; if(EDIT&&s.type==="kept"&&s.tauId&&!isSped(s)) V.pick=s.tauId; const c=xToComp(px); PB.headC=asComp(c); if(PB.playing) startAt(c); draw(); drawSrc(); updateSelBar(); }
        if(V.pick===null) draw(); });
      A("#fold").addEventListener("dblclick",(e: MouseEvent)=>{ const rect=A("#fold").getBoundingClientRect(); const px=(e.clientX-rect.left)+V.scrollX;
        const s=V.segs[layout.segAtX(V.layout,px)]; if(s&&s.sourceStart!==undefined&&s.sourceEnd!==undefined) audition(s.sourceStart,s.sourceEnd,s.sourceId); });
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
        gutterDrag = k ? {mode:k,anchor:layout.xToCompHeld(V,cx),startX:cx,armed:true}
                       : {mode:"new",anchor:layout.xToCompHeld(V,cx),startX:cx,armed:false};
        window.addEventListener("mousemove",gutterMove); window.addEventListener("mouseup",gutterUp); });
      if(EDIT){
        // Over a sped clip (its badge is drawn in drawBody): why nothing on it can be grabbed.
        A("#fold").addEventListener("mousemove",(e: MouseEvent)=>{ const cx=clientContentX(e);
          const s=inGutterY(e)||inOverviewY(e)||inMarkerY(e)?undefined:V.segs[layout.segAtX(V.layout,cx)];
          A("#fold").title=s&&isSped(s)?SPED_WHY:""; });
        // The overview and marker strips are navigation, not clips: their own handlers above own
        // them. Without this skip a click-drag in the overview armed a marquee (→ "remove N
        // clips") and this hover cleared the overview's pointer cursor.
        A("#fold").addEventListener("mousemove",function(e: MouseEvent){ if(IX.drag) return; if(inGutterY(e)||inOverviewY(e)||inMarkerY(e)||onPickDel(e)) return;   // gutter cursor is handled above
          const h=pickEdge(V.layout,edgeCandsAt(clientContentX(e)),eTopHalf(e));
          if((h&&!IX.hoverEdge)||(!h&&IX.hoverEdge)||(h&&IX.hoverEdge&&(h.segIdx!==IX.hoverEdge.segIdx||h.edge!==IX.hoverEdge.edge))){ IX.hoverEdge=h; draw(); }
          A("#fold").style.cursor=h?"ew-resize":""; });
        A("#fold").addEventListener("mousedown",function(e: MouseEvent){ if(SY.frozen)return; if(inGutterY(e)||inOverviewY(e)||inMarkerY(e))return;   // the gutter / overview / marker handlers above own those strips
          const cx=clientContentX(e);
          // active selection's fine-tune handles win over the (permanent) trim handles
          if(SEL.foldSel){ for(const k of ["t0","t1"] as const){ const hx=compToX(SEL.foldSel[k]);
            if(hx>=0&&Math.abs(cx-hx)<=HANDLE_PX){ e.preventDefault();
              IX.selDrag={kind:"fold",mode:k,armed:true,startX:cx};
              window.addEventListener("mousemove",selMove); window.addEventListener("mouseup",selUp); return; } } }
          const h=pickEdge(V.layout,edgeCandsAt(cx),eTopHalf(e));
          if(h){ e.preventDefault(); const s=V.segs[h.segIdx];
            IX.drag={tauId:s.tauId!,edge:h.edge,segIdx:h.segIdx,previewSrc:(h.edge==="start"?s.sourceStart!:s.sourceEnd!)};
            IX.hoverEdge={segIdx:h.segIdx,edge:h.edge};
            window.addEventListener("mousemove",winDragMove); window.addEventListener("mouseup",winDragUp); return; }
          // clip body: arm a marquee — becomes a selection after 4px of movement, else a plain
          // click (seek). Same zoom gate as the trim handles (the overlay that draws it is off below).
          if(V.pxps<WORD_MIN_PXPS) return;
          if(!roomAround(spedInComp(V.segs),layout.xToCompHeld(V,cx))){ clearSel(); return; }   // a sped clip — the click still seeks
          IX.selDrag={kind:"fold",mode:"new",anchor:layout.xToCompHeld(V,cx),armed:false,startX:cx};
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
    segAtBiasAfter,
    updateZoomLabel, updateSelBar, selMove, selUp, clearSel };
}
