// client/widgets/source-lane.ts — the source panel (#src): one lane per microphone.
//
// Owns the panel's pointer gestures: scrub, the per-track silence and restore (dragging a cut
// line), the lane marquee's mousedown, solo buttons and the sequence overview. A draw computes a
// frame from the store (client/source-frame.ts) and paints it (source-paint.ts); the handlers ask
// that frame what is under the pointer. What a cut line can do is client/lane-geometry.ts.
//
// In: the store's slices, and SourceLaneDeps. Out: pixels, the window on screen (IX.srcW0/srcW1,
// which the transport pages by), the last frame, and edits, which it only ever dispatches (exec
// "edit.redactTrack", "edit.restoreTrack"). It never imports another widget; main.ts wires what
// crosses. The marquee's move and up handlers are the fold lane's, passed as they are: a wrapper
// here would never be removed from the window.

import { store } from "../store.js";
import { asSeq } from "../time.js";
import { exec, type Widget } from "../registry.js";
import { createTilePainter } from "../tile-painter.js";
import { createLabels } from "../label-painter.js";
import { labelKey } from "../layers.js";
import { fmt } from "../util.js";
import { SRC_MIN } from "../lane-geometry.js";
import { laneName, laneSet, sourceFrame, sourceHitAt, sourceHoverAt, timeAt, type SourceFrame, type SourceTarget } from "../source-frame.js";
import { paintSource } from "../source-paint.js";
import { srcClicks } from "../click-guard.js";
import { A } from "../dom.js";
import { previewTrackSilence, type TrackSilenceGesture } from "../../lib/fst/silence-preview.js";
import { DPR } from "../paint.js";
import { SPED_WHY } from "../../lib/fst/sped-clips.js";
import { dragIntoGap } from "../../lib/fst/lane-gaps.js";

export interface SourceLaneDeps {
  /** source-panel status readout (transport.updateStatus) — drawSrc opens with it */
  updateStatus: () => void;
  /** solo / unsolo one source lane in the source panel (transport.toggleSolo) — the lane's button */
  toggleSolo: (lane: number) => void;
  /** take source-panel focus at source-time t (transport.focusSrc) — click / wheel */
  focusSrc: (t: number | null) => void;
  /** seek + play the source transport at source-time t (transport.srcStartAt) — click scrub */
  srcStartAt: (t: number) => void;
  /** top lane follows a source click to the mapped comp point (transport.followTopFromSrc) — click */
  followTopFromSrc: (t: number) => void;
  /** refresh the #zoomval readout (widgets/fold.ts, forwarded) */
  updateZoomLabel: () => void;
  /** reposition the floating selection action bar (widgets/fold.ts, forwarded) */
  updateSelBar: () => void;
  /** the marquee move handler — the lane-marquee mousedown attaches it (widgets/fold.ts, forwarded) */
  selMove: (e: MouseEvent) => void;
  /** the marquee up handler — the lane-marquee mousedown attaches it (widgets/fold.ts, forwarded) */
  selUp: () => void;
  /** --allow-write flag: gates the edge-drag/marquee gestures + the redact overlays (main.ts EDIT) */
  EDIT: boolean;
}

export interface SourceLaneWidget {
  widget: Widget;
  /** repaint the source panel — REG_CTX.drawSrc forwards here; every main-resident drawSrc() call does too */
  drawSrc: () => void;
  /** the last frame drawn (source-frame.ts), null before the first */
  frame: () => SourceFrame | null;
}

export function createSourceLane(deps: SourceLaneDeps): SourceLaneWidget {
  const { updateStatus, focusSrc, srcStartAt, followTopFromSrc, updateZoomLabel, updateSelBar, selMove, selUp, toggleSolo, EDIT } = deps;
  const PB = store.state.playback;
  const V = store.state.view;
  const IX = store.state.interaction;
  const SEL = store.state.selection;
  const PR = store.state.problems;
  const PF = store.state.prefs;
  const SY = store.state.sync;

  // What a silence gesture will ACTUALLY cut: a sliver under a frame folds in, and the span is
  // clamped to its clip and joins a spacer it abuts. Not re-derived here: silence-preview.ts runs
  // the builder the edit runs. Kept per gesture until it, or the doc, moves. Null when the edit
  // would refuse (the plain gesture shows).
  type Silence = { s0: number; s1: number }[] | null;
  const cuts=new Map<TrackSilenceGesture["op"],{ key: string; spans: Silence }>();
  function silence(g: TrackSilenceGesture): Silence {
    const doc=store.state.doc, ref=g.trackMediaRefId; if(!doc.resolved||!(g.s1>g.s0)) return null;
    const key=[ref,g.speaker,g.s0,g.s1,doc.seq].join("|"), was=cuts.get(g.op); if(was?.key===key) return was.spans;
    const spans=previewTrackSilence(doc.resolved,g)?.filter((x)=>!ref||x.trackMediaRefId===ref)??null;
    cuts.set(g.op,{key,spans}); return spans; }

  const tiles=createTilePainter(()=>drawSrc()), getLabels=createLabels(()=>drawSrc());
  /** The last frame drawn: what the pointer handlers ask what is under them. */
  let frame: SourceFrame | null = null;

  function drawSrc(){
    updateStatus();
    const c=A("#src") as HTMLCanvasElement, ctx=c.getContext("2d")!, {ref,names,NT}=laneSet(V);
    const showLabels=PF.vocab.some((l)=>PF.layerOn[labelKey("src",l.kind)]), clip=V.segs[V.sel];
    const wantLabels=(showLabels||PF.layerOn.s_free)&&clip?.sourceStart!==undefined&&names.length>0;
    frame=sourceFrame({ view:V, width:c.clientWidth, laneH:Math.max(60,PF.srcLaneH||150), play:PB,   // the side resize strip sets PF.srcLaneH
      edge:IX.srcEdge, hoverEdge:IX.hoverSrcEdge, hoverBand:IX.hoverBand, selection:SEL.laneSel, finding:PR.probSrcRange,
      layers:PF.layerOn, showLabels, labels:wantLabels?Array.from({length:NT},(_,i)=>getLabels(i,ref)?.labels??null):[],
      edit:EDIT, silence, measure:(font,text)=>{ ctx.font=font; return ctx.measureText(text).width; } });
    // assigning canvas.width blanks the bitmap even when the value is unchanged
    if(c.width!==frame.w||c.height!==frame.h){ c.width=frame.w; c.height=frame.h; c.style.height=frame.cssH+"px"; }
    paintSource(ctx,frame,tiles);
    if(frame.caption!==null) A("#srcname").textContent=frame.caption;
    if(frame.kind==="notice") return;
    A("#srcfoc").textContent=frame.focusNote;
    IX.srcW0=frame.win.w0; IX.srcW1=frame.win.w1;
    updateZoomLabel();
    if(frame.selection) updateSelBar();
  }

  // ── per-track redact (op 2): grab a CUT LINE in one lane and drag it, exactly like the
  // top-bar cut-edge drag — but here it silences just that track from the cut to where you
  // release. The drag is clamped to the tau on that lane containing the cut, so it can never
  // cross into a gap (lane-geometry.ts edgeRange).
  /** The pointer in canvas px, as a frame measures. */
  const at=(e: MouseEvent)=>{ const r=A("#src").getBoundingClientRect(); return {x:(e.clientX-r.left)/r.width*(frame?.w??0),y:(e.clientY-r.top)*DPR}; };
  /** The track a lane of the last frame stands for, as an edit names it. */
  function trackOf(lane: number){ const l=frame?.kind==="lanes"?frame.lanes:null; return { speaker:laneName(l?.names??[],lane), ref:l?.trackIds[lane] }; }
  const spanText=(s0: number,s1: number)=>fmt(s0)+"–"+fmt(s1)+" ("+(s1-s0).toFixed(2)+"s)";
  function restore(lane: number,s0: number,s1: number){ const t=trackOf(lane);
    exec("edit.restoreTrack",{...t,s0:asSeq(s0),s1:asSeq(s1),okMsg:"restored "+t.speaker+" "+spanText(s0,s1)}); }

  function srcEdgeMove(e: MouseEvent){ const d=IX.srcEdge; if(!d||frame?.kind!=="lanes")return;
    d.pos=Math.max(d.lo,Math.min(d.hi,timeAt(frame,at(e).x)));  // clamp to the tau containing the cut
    if(Math.abs(d.pos-d.cut)>0.005) d.moved=true; drawSrc(); }
  function srcEdgeUp(){ window.removeEventListener("mousemove",srcEdgeMove); window.removeEventListener("mouseup",srcEdgeUp);
    const d=IX.srcEdge; IX.srcEdge=null; IX.hoverSrcEdge=null; if(!d){ drawSrc(); return; }
    const s0=Math.min(d.cut,d.pos), s1=Math.max(d.cut,d.pos);   // the source panel's x-axis is sequence time
    if(!d.moved||s1-s0<SRC_MIN){ drawSrc(); return; }         // no real drag = a click; let focus/seek handle it
    srcClicks.released();
    drawSrc();
    // direction decides the op: dragging INTO the adjacent removed band (the gap side) brings
    // audio back (restore); dragging into the audio silences it (redact). The reverse gesture.
    // The commit dispatches through the command table (handled in edits-controller.ts): restore via
    // edit.restoreTrack, silence via edit.redactTrack carrying coord:"sequence".
    if(dragIntoGap(d)){ restore(d.lane,s0,s1); return; }
    const t=trackOf(d.lane);
    exec("edit.redactTrack",{...t,s0:asSeq(s0),s1:asSeq(s1),okMsg:"silenced "+t.speaker+" "+spanText(s0,s1),coord:"sequence"}); }

  /** Jump the window anywhere in the sequence. Read-only navigation. focusSrc is mandatory: without
   *  focus the window is pinned to the comp playhead and would snap straight back. */
  function overviewSeek(t: number){ focusSrc(t); PB.srcCenter=asSeq(t); drawSrc(); }
  function follow(move: (e: MouseEvent)=>void,up: ()=>void){ window.addEventListener("mousemove",move); window.addEventListener("mouseup",up); }

  /** The pointer over each target. */
  const CURSOR: Record<SourceTarget["kind"],string>={ overview:"pointer", solo:"", restore:"pointer", selectionEdge:"", cut:"ew-resize", lane:"", ruler:"" };
  function hover(e: MouseEvent){ if(IX.srcEdge||frame?.kind!=="lanes") return;
    const {x,y}=at(e), c=A("#src");
    if(EDIT&&sourceHitAt(frame,x,y)?.kind!=="overview"){   // the overview strip owns the pointer up there
      const {edge,band,sped}=sourceHoverAt(frame,x,y), e0=IX.hoverSrcEdge, b0=IX.hoverBand;
      c.title=sped?SPED_WHY:"";
      if(edge?.lane!==e0?.lane||edge?.cut!==e0?.cut||band?.lane!==b0?.lane||band?.gl!==b0?.gl||band?.gr!==b0?.gr){ IX.hoverSrcEdge=edge; IX.hoverBand=band; drawSrc(); } }
    const hit=sourceHitAt(frame,x,y);   // after the redraw: a hovered band has just got its ✕
    c.style.cursor=hit?CURSOR[hit.kind]||(IX.hoverSrcEdge?"ew-resize":""):""; }

  function press(e: MouseEvent){ if(frame?.kind!=="lanes") return;
    const {x,y}=at(e), hit=sourceHitAt(frame,x,y), canEdit=EDIT&&!SY.frozen; if(!hit) return;
    switch(hit.kind){
      // jump there, and drag along the strip to sweep the window
      case "overview": { e.preventDefault(); srcClicks.pressed(); overviewSeek(hit.t);
        const mv=(m: MouseEvent)=>{ const p=at(m), on=frame&&sourceHitAt(frame,p.x,p.y); if(on?.kind==="overview") overviewSeek(on.t); };
        const up=()=>{ window.removeEventListener("mousemove",mv); window.removeEventListener("mouseup",up); };
        follow(mv,up); return; }
      case "ruler": return;
      // ✕ → restore the whole removed band (bring the silenced audio back), one click.
      case "restore": if(!canEdit) return; e.preventDefault(); srcClicks.pressed();
        IX.hoverBand=null; drawSrc(); restore(hit.lane,hit.gl,hit.gr); return;
      case "selectionEdge": if(!canEdit) return; e.preventDefault();
        IX.selDrag={kind:"lane",mode:hit.end==="s0"?"t0":"t1",lane:hit.lane,armed:true,startX:e.clientX}; follow(selMove,selUp); return;
      case "cut": { if(!canEdit) return; e.preventDefault();
        IX.srcEdge={...hit.edge,pos:hit.edge.cut,moved:false}; follow(srcEdgeMove,srcEdgeUp); return; }
      // lane body: arm a marquee (selection after 4px; else the trailing click focuses/seeks, or solos)
      case "solo": case "lane": if(!canEdit) return;
        if(hit.kind==="lane"&&hit.sped){ exec("sel.clear"); return; }   // a sped clip's stretch
        IX.selDrag={kind:"lane",mode:"new",lane:hit.lane,anchor:hit.t,armed:false,startX:e.clientX}; follow(selMove,selUp);
    } }

  function click(e: MouseEvent){ if(srcClicks.claimed()||!frame) return;   // a drag, a marquee or the ✕, not a seek
    const {x,y}=at(e), hit=sourceHitAt(frame,x,y); if(!hit) return;
    if(hit.kind==="overview"){ overviewSeek(hit.t); return; }
    if(hit.kind==="solo"){ toggleSolo(hit.lane); return; }
    if(!PB.srcFocus) focusSrc(hit.t);                            // first click = take focus + drop playhead
    else { PB.srcHead=asSeq(Math.max(0,hit.t)); if(PB.srcPlaying) srcStartAt(PB.srcHead); drawSrc(); }   // scrub
    followTopFromSrc(hit.t); }

  // Double-click plays from here on the source transport: the playhead moves and Space stops it (a
  // detached audition clip showed no head and had no stop). ⌥ solos the lane under the pointer first.
  function doubleClick(e: MouseEvent){ if(!frame) return; const {x,y}=at(e), hit=sourceHitAt(frame,x,y); if(!hit) return;
    const lane=!e.altKey||hit.kind==="overview"||hit.kind==="ruler"?-1:hit.kind==="cut"?hit.edge.lane:hit.lane;
    if(lane>=0&&PB.soloTrack!==lane) toggleSolo(lane);
    focusSrc(Math.max(0,hit.t)); srcStartAt(Math.max(0,hit.t)); }

  function wheel(e: WheelEvent){ e.preventDefault(); if(frame?.kind!=="lanes") return;
    const {x}=at(e), tAt=timeAt(frame,x), f=x/frame.w;
    if(!PB.srcFocus) focusSrc(null);
    if(e.shiftKey||e.ctrlKey||e.metaKey){
      PB.srcPxps=Math.max(0.25,Math.min(6000,PB.srcPxps*Math.exp(-e.deltaY*0.0015)));   // floor 0.25 px/s: ~90 min across a 1400px lane (was 2 = ~12 min); peaks bottom out at 1 bin/s, plenty at that width
      const span=Math.max(0.5,(A("#src").clientWidth||1000)/PB.srcPxps); PB.srcCenter=asSeq(Math.max(0,tAt-(f-0.5)*span));   // zoom around cursor (tAt on the seq clock)
    } else { const d=(Math.abs(e.deltaX)>Math.abs(e.deltaY)?e.deltaX:e.deltaY); PB.srcCenter=asSeq(Math.max(0,PB.srcCenter+d/PB.srcPxps)); }
    drawSrc(); }

  const widget: Widget = {
    id: "source-lane",
    mount(){
      const c=A("#src") as HTMLCanvasElement;
      c.addEventListener("click",click);
      c.addEventListener("dblclick",doubleClick);
      c.addEventListener("mousedown",press);
      c.addEventListener("mousemove",hover);
      c.addEventListener("wheel",wheel,{passive:false});
      // leaving the panel clears the hover reveal / ✕ so they don't stick
      if(EDIT) c.addEventListener("mouseleave",()=>{ if(IX.srcEdge)return;
        const lit=IX.hoverSrcEdge||IX.hoverBand; IX.hoverSrcEdge=null; IX.hoverBand=null; c.style.cursor=""; if(lit) drawSrc(); });
    },
  };
  return { widget, drawSrc, frame: ()=>frame };
}
