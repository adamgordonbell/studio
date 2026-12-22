// client/widgets/source-lane.ts — the source-lane widget.
//
// Owns the source panel's GEOMETRY + GESTURES + PAINTING only: srcWindow (the on-screen
// source window matched to the fold px/s), drawSrc (the ~230-line per-track waveform painter),
// the source-canvas event handlers (click / mousemove / mousedown / dblclick / wheel, wired at
// mount), and the per-track redact EDGE-DRAG family (srcLaneFromY / srcEdgeInfo /
// srcEdgeHit / srcEdgeMove / srcEdgeUp). It also owns the `ux` holder — the per-frame lane
// geometry cache (rich/non-JSON, so it stays OUT of the store) that drawSrc stashes each frame
// and the drag handlers read to map y→lane / snap to a cut / clamp a redact span. SRC_HANDLE_PX /
// SRC_MIN (the source-edge hit radius + smallest redact span) move in with the family.
//
// It reads the store slices directly (PB/V/IX/SEL/PR/PF/SY) and the source-lane on-screen window
// IX.srcW0/srcW1 (which drawSrc writes each frame). zoomBucket is the one peaks import (the tile
// bucket for the source lane's px/s); the tile FETCH+PAINT path (enqueueTile/tilesPeak/drawTiled/
// refParam) lives in the fold widget — it is shared with the fold draw(), so tilesPeak/drawTiled
// ride in via deps rather than being duplicated here.
//
// Outbound (widget -> main-resident or other-widget code), via the typed `deps` object:
//   - transport (widgets/transport.ts, a widget never imports another widget): updateStatus (drawSrc
//     opens with it), audition (dblclick), focusSrc / srcStartAt / followTopFromSrc (click + wheel).
//   - fold geometry / shared canvas helpers owned by widgets/fold.ts: compToX, tilesPeak,
//     drawTiled, getLabels, drawLabels, drawFreedom, updateZoomLabel, updateSelBar. Used by BOTH
//     drawSrc and the fold's own draw(), and a widget never imports another widget, so main.ts
//     forwards them in via deps. (drawFreedom is used only by drawSrc today, but it is a
//     sibling of getLabels/drawLabels in the fold label-draw family, so it rides the same seam.)
//   - marquee drag handlers selMove/selUp (the fold's marquee family; shared by the fold AND lane
//     marquees) — the lane-marquee mousedown attaches them as window listeners.
//   The pure formatters fmt/fmtR + rangeIn are imported straight from the leaf ../util.js.
//   The layer helpers LON/labelKey (over PF) + the paint constants DPR/COL/TRACKCOLS/TRACKDIM/RAWCOL/
//   WORD_MIN_PXPS + the EDIT write flag stay shared with the fold draw / sidebar that live in
//   main.ts, so they are passed in via deps rather than duplicated.
//
// Edits (redactTrack/restoreTrack invocations) stay OUT of this widget — the edits controller is
// edits-controller.ts. The edge-drag commit dispatches through the command table: exec("edit.redactTrack", …)
// for a silence and exec("edit.restoreTrack", …) for a restore; edits-controller.ts registers both.
// edit.redactTrack carries a `coord:"sequence"` arg for the source-panel drag (absent = comp coords).
//
// Test hooks __src / __srcFocusAt stay in main.ts (Ground rules — hook shapes are frozen). __src
// reads ux.laneInfo, now widget-private, via the exported laneInfo() getter; __srcFocusAt calls the
// main-resident drawSrc forwarder (which forwards here) and reads IX.srcW0/srcW1 (store) directly.
//
// This module joins the STRICT tsconfig program (client/tsconfig.check.json). The bodies below are
// the verbatim main.ts functions; only minimal honest annotations were added to satisfy strict
// (number-typed params, `!` non-null narrowings on the optional SegLike time fields + ux.laneInfo
// the sole callers already guarantee, a `ref as string` cast on the refClips index, and an `any`
// cast on the laneSel dynamic-key read). No logic was restructured; the dense style is preserved.

import { store, type SegLike } from "../store.js";
import { asSeq } from "../time.js";
import { exec, type Widget } from "../registry.js";
import { zoomBucket, type EditorTileKind, type WaveTileKind, type LabelsReply } from "../peaks.js";
import { rangeIn, fmt, fmtR } from "../util.js";
import { coverageSlack } from "../../lib/label-coverage.js";
import { A } from "../dom.js";
import type { SeqLabel } from "../../lib/labels.js";
import type { TrackRefId } from "../../lib/id-types.js";
import { previewTrackSilence } from "../../lib/fst/silence-preview.js";
import { roomAround, spedInSource, SPED_WHY } from "../../lib/fst/sped-clips.js";
import { laneGaps, dragIntoGap, LANE_GAP_MIN_S, type GapKind } from "../../lib/fst/lane-gaps.js";

/** The per-frame source-lane geometry cache drawSrc stashes for the drag handlers. */
type LaneInfo = { NT: number; names: string[]; trackIds: TrackRefId[]; ref: string | null; cssH: number; rulerCss: number; cuts: number[]; laneCuts: number[][]; taus: [number, number][][];
  /** what the lane selection will ACTUALLY silence (sequence time), when it is on screen — the
   *  selbar's button and the Playwright suite read it (silencePreview below) */
  silencePv?: { s0: number; s1: number }[] | null };

export interface SourceLaneDeps {
  /** source-panel status readout (transport.updateStatus) — drawSrc opens with it */
  updateStatus: () => void;
  /** fire-and-forget /audition of [s0,s1] on ref (transport.audition) — the dblclick handler */
  audition: (s0: number, s1: number, ref?: string | null, track?: number) => void;
  /** solo / unsolo one source lane in the source panel (transport.toggleSolo) — the lane's button */
  toggleSolo: (lane: number) => void;
  /** take source-panel focus at source-time t (transport.focusSrc) — click / wheel */
  focusSrc: (t: number | null) => void;
  /** seek + play the source transport at source-time t (transport.srcStartAt) — click scrub */
  srcStartAt: (t: number) => void;
  /** top lane follows a source click to the mapped comp point (transport.followTopFromSrc) — click */
  followTopFromSrc: (t: number) => void;
  /** comp-time -> content px (widgets/fold.ts geometry, via a main.ts forwarder) */
  compToX: (t: number) => number;
  /** peak amplitude across a source span for autoscale (widgets/fold.ts tile path, forwarded) */
  tilesPeak: (kind: WaveTileKind, ref: string, track: string, srcT0: number, srcT1: number, bucket: number) => number;
  /** paint a waveform from grid tiles (widgets/fold.ts tile path, forwarded) */
  drawTiled: (ctx: CanvasRenderingContext2D, kind: EditorTileKind, ref: string, track: string, srcT0: number, srcT1: number, x: number, w: number, bucket: number, y0: number, h: number, col: string | null, gain: number, bands?: number) => void;
  /** per-track labeled spans for a lane (widgets/fold.ts label family, forwarded) */
  getLabels: (key: string | number, ref?: string | null) => LabelsReply | null;
  /** paint the labeled-kind spans (widgets/fold.ts label family, forwarded) */
  drawLabels: (ctx: CanvasRenderingContext2D, lane: string, labels: SeqLabel[], xOf: (t: number) => number, vis: (a: number, b: number) => boolean, y0: number, y1: number, showText: boolean) => void;
  /** paint the edge-freedom overlay (widgets/fold.ts label family, forwarded) */
  drawFreedom: (ctx: CanvasRenderingContext2D, labels: SeqLabel[], xOf: (t: number) => number, vis: (a: number, b: number) => boolean, y0: number, y1: number, showDb: boolean) => void;
  /** refresh the #zoomval readout (widgets/fold.ts, forwarded) */
  updateZoomLabel: () => void;
  /** reposition the floating selection action bar (widgets/fold.ts, forwarded) */
  updateSelBar: () => void;
  /** layer on? — reads PF.layerOn (main.ts LON, shared with fold/sidebar) */
  LON: (id: string) => boolean;
  /** (lane,kind) -> stable persistence/LON key (main.ts labelKey, shared with fold) */
  labelKey: (lane: string, kind: string) => string;
  /** the marquee move handler — the lane-marquee mousedown attaches it (widgets/fold.ts, forwarded) */
  selMove: (e: MouseEvent) => void;
  /** the marquee up handler — the lane-marquee mousedown attaches it (widgets/fold.ts, forwarded) */
  selUp: () => void;
  /** --allow-write flag: gates the edge-drag/marquee gestures + the redact overlays (main.ts EDIT) */
  EDIT: boolean;
  /** device pixel ratio for the canvas (main.ts DPR) */
  DPR: number;
  /** below this px/s, word marks are hidden (main.ts WORD_MIN_PXPS) */
  WORD_MIN_PXPS: number;
  /** clip-kind colours {keep,cut,silence} (main.ts COL) */
  COL: { keep: string; cut: string; silence: string };
  /** one bright colour per source track (main.ts TRACKCOLS) */
  TRACKCOLS: string[];
  /** context (dim) colour per source track (main.ts TRACKDIM) */
  TRACKDIM: string[];
  /** raw edit-boundary marker colour (main.ts RAWCOL) */
  RAWCOL: string;
}

export interface SourceLaneWidget {
  widget: Widget;
  /** repaint the source panel — REG_CTX.drawSrc forwards here; every main-resident drawSrc() call does too */
  drawSrc: () => void;
  /** the per-frame lane geometry (ux.laneInfo) — __src / updateSelBar / doSilenceSel read it through this getter */
  laneInfo: () => LaneInfo | null;
}

export function createSourceLane(deps: SourceLaneDeps): SourceLaneWidget {
  const { updateStatus, focusSrc, srcStartAt, followTopFromSrc, compToX, tilesPeak, drawTiled,
    getLabels, drawLabels, drawFreedom, updateZoomLabel, updateSelBar, LON, labelKey,
    selMove, selUp, toggleSolo, EDIT, DPR, WORD_MIN_PXPS, COL, TRACKCOLS, TRACKDIM, RAWCOL } = deps;
  const PB = store.state.playback;
  const V = store.state.view;
  const IX = store.state.interaction;
  const SEL = store.state.selection;
  const PR = store.state.problems;
  const PF = store.state.prefs;
  const SY = store.state.sync;

  // srcLaneInfo — the per-frame lane geometry stashed each drawSrc for the drag handler {NT,names,ref,cssH,
  // rulerCss,cuts,laneCuts,taus} — is rich/non-JSON, so it stays OUT of the store in this module holder.
  const ux: {
    laneInfo: LaneInfo | null;
    delBtn: { xCss: number; yCss: number; rCss: number; lane: number; gl: number; gr: number } | null;
    /** last-drawn whole-sequence overview strip: its extent + height, so the pointer handlers
     *  can map an x back to a sequence time without re-deriving the extent. Null = not drawn. */
    overview: { seqEnd: number; h: number } | null;
    /** each lane's solo button as last drawn (CSS px), for the click */
    soloBtns: { x0: number; y0: number; x1: number; y1: number }[];
  } = { laneInfo: null, delBtn: null, overview: null, soloBtns: [] };
  // Whole-sequence overview strip, above the ruler. Declared here (not inside drawSrc) because
  // the canvas height and the pointer hit-tests both need it. Two units on purpose: the canvas
  // draws in DEVICE px, the DOM hands us CSS px.
  const SOVER_CSS = 24;
  const SOVERB = SOVER_CSS * DPR;
  const SRC_HANDLE_PX = 7;   // hit-radius (css px) for a source-lane clip edge
  const SRC_MIN = 0.03;      // smallest redact span we let an edge drag produce (seconds)

  // What a silence gesture on a lane will ACTUALLY cut: a sliver under a frame folds in, and
  // the span is clamped to its clip and joins a spacer it abuts. Not
  // re-derived here: lib/fst/silence-preview.ts runs the same builder the edit runs and reads
  // back where its spacers land. Memoised on the gesture + the doc seq, so a drag frame only
  // recomputes when the gesture moved. Null when the edit would refuse (the plain gesture shows).
  const pv: { key: string; spans: { s0: number; s1: number }[] | null } = { key: "", spans: null };
  function silencePreview(op: "silence-range" | "redact", ref: TrackRefId | undefined, name: string | undefined, s0: number, s1: number){
    const doc=store.state.doc; if(!doc.resolved||!(s1>s0)) return null;
    const key=op+"|"+(ref??"")+"|"+(name??"")+"|"+s0+"|"+s1+"|"+doc.seq;
    if(key!==pv.key){ const sp=previewTrackSilence(doc.resolved,{op,trackMediaRefId:ref,speaker:name,s0,s1});
      pv.key=key; pv.spans=sp?sp.filter((x)=>!ref||x.trackMediaRefId===ref).map((x)=>({s0:x.s0,s1:x.s1})):null; }
    return pv.spans; }

  /** The gaps between a lane's audio spans, each with its kind from the current view. */
  const gapsOn=(ref: string|null,lane: number,spans: [number,number][])=>laneGaps(spans,(V.gapKinds[ref||""]||[])[lane]);

  /** How each gap kind is drawn. Whether a gap may be edited is the gap's own `restorable`.
   *  Blue / orange / amber with distinct fill, hatch and glyph: never colour alone, no red-green. */
  const GAP_STYLE: Record<GapKind, {
    name: string; fill: string; hatch: string | null; border: string;
    dash: number[]; strike: string | null; label: string; hoverText: string;
  }> = {
    redact: {
      name: "removed",
      fill: "rgba(12,14,19,0.66)", hatch: "rgba(150,160,176,0.32)",
      border: "rgba(255,150,40,0.6)", dash: [4, 3], strike: "rgba(220,160,90,0.7)",
      label: "#caa878", hoverText: "",
    },
    insert: {
      name: "spacing",
      // Flat and quiet: this is structure, not missing content. No hatch, no strike — both
      // of those say "something was taken out of here", and nothing was.
      fill: "rgba(24,34,48,0.55)", hatch: null,
      border: "rgba(110,150,200,0.45)", dash: [], strike: null,
      label: "#7d93ad", hoverText: "⇥ spacing — locked (no audio under it)",
    },
    unknown: {
      name: "irregular",
      // Deliberately louder than the other two: this is the damage shape one real episode shipped with.
      // It DOES cover audio, but its length and the source jump disagree, so how much is
      // unknowable — and guessing is how it got this way.
      fill: "rgba(40,32,16,0.62)", hatch: "rgba(210,170,90,0.26)",
      border: "rgba(230,180,80,0.85)", dash: [2, 2], strike: null,
      label: "#d2aa5a", hoverText: "⚠ irregular spacer — locked (length ≠ source jump)",
    },
  };

  /** The source-clock point under the COMP playhead, for the unfocused (comp-locked) lane.
   *  Usually the head is inside the selected clip. After a lint-row click it is NOT: aud.arm
   *  parks the head at the armed band's start, one roll-in BEFORE the finding, which can land
   *  in the previous clip. That used to fail the in-clip test, so the lane fell back to
   *  centering on the clip and drew no playhead at all — the "goes to roughly the right spot
   *  but the two playheads don't line up" case. So: try the selected clip, then any kept clip
   *  of the SAME recording that actually contains the head, then clamp into the selected clip.
   *  The window and the playhead both read this one function, so they cannot disagree. */
  function srcAnchor(s: SegLike): number {
    if(s.outStart!==undefined && PB.headC>=s.outStart && PB.headC<=s.outEnd!) return s.sourceStart!+(PB.headC-s.outStart);
    for(const k of V.segs){
      if(k.type!=="kept"||k.sourceId!==s.sourceId||k.outStart==null||k.outEnd==null||k.sourceStart==null) continue;
      if(PB.headC>=k.outStart&&PB.headC<=k.outEnd) return k.sourceStart+(PB.headC-k.outStart);
    }
    if(s.outStart===undefined) return (s.sourceStart!+s.sourceEnd!)/2;
    return Math.max(s.sourceStart!, Math.min(s.sourceEnd!, s.sourceStart!+(PB.headC-s.outStart)));
  }

  // window over the source timeline, matched to the fold lane's px/s (same horizontal scale)
  function srcWindow(s: SegLike){
    const cssW=A("#src").clientWidth||1000;
    if(PB.srcFocus){ const span=Math.max(0.5,cssW/PB.srcPxps); const w0=Math.max(0,PB.srcCenter-span/2); return {w0, w1:w0+span}; }
    // locked: same px/s as the top lane, panned so the source time under the comp playhead
    // sits at the SAME screen-x as the top playhead — the two playheads line up vertically,
    // and you see real source context before/after the spot (not the whole clip squashed to fit).
    const span=Math.max(0.5, cssW/V.pxps);
    const srcHead = srcAnchor(s);   // LOCAL: the source-clock point under the comp playhead (not PB.srcHead)
    const topX = compToX(PB.headC)-V.scrollX;        // css px from the left edge of the fold canvas
    if(topX>=0&&topX<=cssW) return {w0:Math.max(0, srcHead - topX/V.pxps), w1:Math.max(0, srcHead - topX/V.pxps)+span};
    // The head is off-screen in the top lane: a lint-row click parks it one roll-in before
    // the finding while the top lane centres on the finding, and scrolling does the same.
    // Centring on the head then shows source the top lane is not showing. Follow the top
    // lane instead: take the kept clip under the middle of its view (else the nearest kept
    // clip on screen) and put that clip's source under the same x, so the same words sit
    // under each other in both lanes whatever the head is doing.
    const midX = V.scrollX + cssW/2;
    let best: {src:number; x:number} | null = null, bestD = Infinity;
    for(let i=0;i<V.layout.length;i++){ const L=V.layout[i], k=V.segs[i];
      if(!k||k.type!=="kept"||k.sourceStart==null||L.w<=0||L.x+L.w<V.scrollX||L.x>V.scrollX+cssW) continue;
      const x=Math.max(L.x,Math.min(L.x+L.w,midX)), d=Math.abs(x-midX)+(k.sourceId===s.sourceId?0:1e9);
      if(d<bestD){ bestD=d; best={src:k.sourceStart+(x-L.x)/V.pxps, x:x-V.scrollX}; } }
    const w0 = best ? Math.max(0, best.src - best.x/V.pxps) : Math.max(0, srcHead - (cssW/2)/V.pxps);
    return {w0, w1:w0+span};
  }

  // source context — N stacked per-track waveforms (one per source mic), in speaker colours
  // updateStatus (the source-panel status readout) lives in widgets/transport.ts;
  // drawSrc calls it through the dep.
  // Does this labeling have any tile overlapping the window? (Labels arrive sorted by start,
  // so the scan bails at the first tile past w1.) Drives the "no labels here" band note.
  function labelsInView(labels: {start:number;end:number}[],w0: number,w1: number){
    for(const t of labels){ if(t.start>w1) return false; if(t.end>=w0) return true; }
    return false;
  }

  function drawSrc(){
    updateStatus();
    ux.delBtn=null;   // re-stashed below only for the hovered removed band
    ux.soloBtns=[]; const soloDraws: (()=>void)[]=[];

    // Lanes follow the SELECTED segment's ref: a combined-sequence clip shows both
    // mics; a narration/overdub clip shows that ref's own single track.
    const selSeg=(V.sel>=0 && V.segs[V.sel])?V.segs[V.sel]:null;
    const names=(selSeg && selSeg.sourceId && V.refTracks[selSeg.sourceId]) || V.srcNames;
    const trackIds=(selSeg && selSeg.sourceId && V.refTrackIds[selSeg.sourceId]) || [];
    const ref=selSeg?selSeg.sourceId??null:null;
    const NT=Math.max(1,names.length);
    // Lanes GROW when a spectrogram is on: a frequency axis needs vertical pixels,
    // and 150px of lane is a smear. Every lane grows, not just the spectro one —
    // uniform lane height is load-bearing (`SRB+i*bandH` is assumed by the paint
    // sites AND by srcLaneFromY/srcEdgeInfo, which map a cursor y back to a lane;
    // per-lane heights would mean rewriting the drag hit-testing too).
    const spectroOn=PB.spectroLane>=0&&PB.spectroLane<NT;
    const laneH=Math.max(60,PF.srcLaneH||150);   // the side resize strip sets PF.srcLaneH
    const cssH=28+SOVER_CSS+NT*(spectroOn?Math.max(260,laneH):laneH);
    const c=A("#src"); const W=c.clientWidth, cw=Math.floor(W*DPR), ch=Math.floor(cssH*DPR);
    if(c.width!==cw||c.height!==ch){ c.width=cw; c.height=ch; c.style.height=cssH+"px"; }
    const ctx=c.getContext("2d"); const H=c.height; ctx.fillStyle="#0b0d11"; ctx.fillRect(0,0,c.width,H);
    // Empty state. This panel IS the per-microphone view — one lane per mic, the thing you
    // come here for — and it used to announce itself as "select a segment above", which says
    // what to do without saying what you get. Name the payoff and the two affordances that
    // are otherwise only in the keys rail; a panel that sits empty most of the time is the
    // one place a first-time reader actually looks.
    if(!selSeg){ A("#srcname").textContent="click a clip in the fold lane above";
      ctx.fillStyle="#556"; ctx.font="22px sans-serif";
      ctx.fillText("click a clip above to open its microphone tracks",20,H/2-14);
      ctx.fillStyle="#445"; ctx.font="15px sans-serif";
      ctx.fillText("one lane per mic  ·  g = spectrogram on a lane  ·  drag a cut line to silence just that track",20,H/2+16);
      return; }
    const s=selSeg;
    if(s.type==="silence"){ A("#srcname").textContent="inserted silence — no source"; ctx.fillStyle="#2a2014"; ctx.fillRect(0,0,c.width,H); ctx.fillStyle=COL.silence; ctx.font="26px sans-serif"; ctx.textAlign="center"; ctx.fillText("SILENCE — "+s.dur!.toFixed(2)+"s (plays as blank, no source)", c.width/2, H/2); ctx.textAlign="left"; return; }
    if(s.sourceStart===undefined){ ctx.fillStyle="#556"; ctx.font="22px sans-serif"; ctx.fillText("(marker — no source waveform)",20,H/2); return; }
    if(names.length===0){ ctx.fillStyle="#556"; ctx.font="22px sans-serif"; ctx.fillText("no source audio for this ref",20,H/2); return; }
    const {w0,w1}=srcWindow(s); IX.srcW0=w0; IX.srcW1=w1;
    const sx=(t: number)=>(t-w0)/(w1-w0)*c.width;
    const spx=PB.srcFocus?PB.srcPxps:V.pxps, srcBucket=zoomBucket(spx);   // tile bucket for the source lane's px/s
    const SRB=26*DPR+SOVERB, usable=H-SRB, bandH=usable/NT;
    // CUT POINTS = every kept-clip boundary of the selected source (the SAME cuts the top
    // lane drags). These are the per-track redact handles: grab a cut line in a lane, drag
    // it → silence that track from the cut to where you release. Dense + aligned with what
    // you see, unlike the audio-tau seams. (refClips below is only the legality clamp.)
    const srcCuts: number[]=[]; { const seen: Record<string, number>={};
      for(const k of V.segs){ if(k.type!=="kept"||k.sourceId!==s.sourceId) continue;
        for(const t of [k.sourceStart,k.sourceEnd]){ if(t==null||t<w0||t>w1) continue;
          const key=t.toFixed(3); if(!seen[key]){ seen[key]=1; srcCuts.push(t); } } }
      srcCuts.sort((a,b)=>a-b); }
    // per-lane audio-tau spans (source time) for clamping a drag to legal audio
    const laneTaus=(EDIT&&V.refClips[ref as string])||[];
    // the tau on lane i that contains time t (or null) — a redact span must stay inside one
    const tauAt=(i: number,t: number)=>{ const ts=laneTaus[i]||[]; for(const cl of ts){ if(cl[0]-1e-6<=t&&t<=cl[1]+1e-6) return cl; } return null; };
    // Per-lane redact cut points = the combined kept-clip boundaries this lane has audio at,
    // UNION this lane's OWN audio-tau span edges. The latter is what makes a per-track
    // redaction's NEW silenced edges immediately grabbable — they live in laneTaus, not in
    // the combined srcCuts (which a per-track silence doesn't change).
    // None inside a sped clip: nothing is edited there (lib/fst/sped-clips.ts).
    const laneCuts: number[][]=[], sped=spedInSource(V.segs,ref);
    for(let i=0;i<NT;i++){ const seen: Record<string, number>={}, cs: number[]=[];
      const add=(t: number|null|undefined)=>{ if(t==null||t<w0||t>w1||!roomAround(sped,t))return; const k=t.toFixed(3); if(!seen[k]){seen[k]=1;cs.push(t);} };
      for(const t of srcCuts){ if(tauAt(i,t)) add(t); }
      for(const sp of (laneTaus[i]||[])){ add(sp[0]); add(sp[1]); }
      cs.sort((a,b)=>a-b); laneCuts.push(cs); }
    // autoscale amplitude across all tracks in the window (matches the fold lane) — from tiles
    let pk=0;
    for(let i=0;i<NT;i++){ const p=tilesPeak("s",ref||"",String(i),w0,w1,srcBucket); if(p>pk)pk=p; }
    const srcGain=pk>0?Math.min(1/pk,8):1;
    // count kept clips of the selected source in view (for the label)
    // …and how far this source runs in all (srcExtent) — the yardstick the labeling coverage
    // check below measures against, so a labeling that stops short is named, not just blank.
    let inWin=0, srcExtent=0;
    for(const k of V.segs){ if(k.type!=="kept"||k.sourceId!==s.sourceId) continue;
      if(k.sourceEnd!>w0&&k.sourceStart!<w1) inWin++;
      if(k.sourceEnd!>srcExtent) srcExtent=k.sourceEnd!; }
    A("#srcname").textContent=NT+" mic"+(NT!==1?"s":"")+" · "+inWin+" clip"+(inWin!==1?"s":"")+" in view · current "+fmt(s.sourceStart)+"–"+fmt(s.sourceEnd!)+" ("+(s.sourceEnd!-s.sourceStart).toFixed(2)+"s)";
    A("#srcfoc").textContent=PB.srcFocus?("◉ FOCUSED — "+fmt(PB.srcHead)+(PB.srcPlaying?" ▶":"")+" · space=play source · click top to relock"):"";
    ctx.fillStyle="#10131a"; ctx.fillRect(0,0,c.width,SRB);
    // N stacked tracks: dim context wave over the whole window, bright current-clip wave, per track
    for(let i=0;i<NT;i++){
      const y0=SRB+i*bandH;
      if(i>0){ ctx.strokeStyle="#1b1f29"; ctx.lineWidth=1; ctx.beginPath(); ctx.moveTo(0,y0); ctx.lineTo(c.width,y0); ctx.stroke(); }
      if(spectroOn&&PB.spectroLane===i){
        // Band count follows the lane's device pixels (~1 band per 2px), so the
        // rows never get upscaled into mush; it rides in `mode` so a resize mints
        // new tile keys instead of mixing row counts inside one cached tile.
        const bands=Math.max(32,Math.min(256,Math.round((bandH-8)/2)));
        drawTiled(ctx,"S",ref||"",String(i),w0,w1,0,c.width,srcBucket,y0+4,bandH-8,null,1,bands);
      } else
      drawTiled(ctx,"s",ref||"",String(i),w0,w1,0,c.width,srcBucket,y0+4,bandH-8,TRACKDIM[i%TRACKDIM.length],srcGain);   // dim context wave over the whole window
      ctx.fillStyle=TRACKCOLS[i%TRACKCOLS.length]; ctx.font="15px -apple-system,sans-serif"; ctx.textAlign="left";
      const label=names[i]||("track "+i);
      ctx.fillText(label, 8, y0+18);
      // Solo button beside the name. Soloed: a filled pill "▶ SOLO · click for both"; the other
      // lanes say "muted". State is in the words and the fill, never colour alone.
      let afterLabel=0;   // where the solo button ends, so the lane hint starts after it
      if(NT>1){ ctx.save(); const nameW=ctx.measureText(label).width; const soloed=PB.soloTrack===i, muted=PB.soloTrack!==null&&!soloed;
        const txt=soloed?"\u25b6 SOLO \u00b7 click for both":muted?"muted \u00b7 solo":"solo";
        ctx.font="600 14px -apple-system,sans-serif";
        const bx=8+nameW+12, bw=ctx.measureText(txt).width+22, by=y0+2, bh=24;
        // painted after the lanes (soloDraws), so a band or a cut handle drawn later can't cover it
        soloDraws.push(()=>{ ctx.save(); ctx.font="600 14px -apple-system,sans-serif"; ctx.textAlign="left"; ctx.strokeStyle=TRACKCOLS[i%TRACKCOLS.length]; ctx.lineWidth=1;
        ctx.fillStyle="#0b0e13"; ctx.fillRect(bx,by,bw,bh);
        if(soloed){ ctx.fillStyle=TRACKCOLS[i%TRACKCOLS.length]; ctx.fillRect(bx,by,bw,bh); ctx.fillStyle="#0b0e13"; }
        else { ctx.strokeRect(bx+0.5,by+0.5,bw,bh); ctx.fillStyle=TRACKCOLS[i%TRACKCOLS.length]; }
        ctx.fillText(txt, bx+11, by+17); ctx.restore(); });
        ux.soloBtns[i]={x0:bx/DPR,y0:by/DPR,x1:(bx+bw)/DPR,y1:(by+bh)/DPR}; afterLabel=bx+bw; ctx.restore(); }
      // Per-track clip EDGES (refClips[ref][i]) — the only legal redact regions. Draw a
      // grabbable handle at each clip edge in this lane so the gesture is discoverable
      // (like the top-bar trim) and the user can see where a drag is allowed to start.
      let edgesShown=0;
      if(EDIT && !IX.srcEdge){
        const top=y0+4, bot=y0+bandH-26;
        for(const t of laneCuts[i]){   // this lane's grabbable cut points (clip edges + its own tau edges)
          edgesShown++;
          const hot=IX.hoverSrcEdge&&IX.hoverSrcEdge.lane===i&&Math.abs(IX.hoverSrcEdge.cut-t)<1e-3;
          const X=sx(t);
          // a draggable cut handle: vertical line + grip tabs top & bottom (like a trim handle)
          ctx.strokeStyle=hot?"#ffd24e":"rgba(255,150,40,0.8)"; ctx.lineWidth=hot?4:2;
          ctx.beginPath(); ctx.moveTo(X,top); ctx.lineTo(X,bot); ctx.stroke();
          ctx.fillStyle=hot?"#ffd24e":"rgba(255,150,40,0.8)"; const gw=hot?6:4;
          ctx.fillRect(X-gw,top,gw*2,6); ctx.fillRect(X-gw,bot-6,gw*2,6);
          if(hot){ ctx.font="12px -apple-system,sans-serif"; ctx.fillStyle="#ffd24e"; ctx.textAlign="center";
            // A cut that BORDERS a removed band is the resize handle for that band — drag
            // away from the gap to grow the silence, into it to give audio back. Saying only
            // "drag to silence" hid the whole restore direction and, worse, read as "the way
            // to make this silence bigger is to draw another one" — which is how one episode ended
            // up with runs of colocated spacers. Name both directions when both exist.
            const gd=IX.hoverSrcEdge!.gapDir;
            ctx.fillText(gd>0 ? "← extend silence · shrink it →"
                       : gd<0 ? "← shrink silence · extend it →"
                       : "drag to silence "+(names[i]||("track "+i)), X, top-4); ctx.textAlign="left"; } }
        const lw=ctx.measureText(label).width;
        ctx.save(); ctx.fillStyle=edgesShown?"rgba(255,150,40,0.8)":"rgba(174,182,196,0.4)"; ctx.font="12px -apple-system,sans-serif";
        ctx.fillText(edgesShown?"— grab a cut line & drag: into audio silences it, into a removed band brings it back":"— no audio on this track here", Math.max(8+lw+8, afterLabel+10), y0+18); ctx.restore();
      }
    }
    // ── whole-sequence overview ───────────────────────────────────────────────────
    // The full sequence across the canvas, with the current window as a bright box. Extent
    // comes from the per-lane clip spans (refClips), which are already sequence-clock — the
    // same numbers the lane clamps drags against, so the strip cannot disagree with the view
    // below it. Coverage is drawn per lane, so the gaps ARE the removed/silent regions: at a
    // glance you get where you are AND how cut-up the tape is around you.
    { const all=(V.refClips[ref as string])||[];
      let seqEnd=0; for(const lane of all) for(const cl of lane) if(cl[1]>seqEnd) seqEnd=cl[1];
      if(seqEnd>0){
        ctx.fillStyle="#0c0f15"; ctx.fillRect(0,0,c.width,SOVERB);
        const ox=(t: number)=>t/seqEnd*c.width;
        const lh=Math.max(2,Math.floor((SOVERB-8)/Math.max(1,all.length)));
        for(let i=0;i<all.length;i++){
          ctx.fillStyle=TRACKCOLS[i%TRACKCOLS.length];
          const y=4+i*lh;
          for(const cl of all[i]){ const x0=ox(cl[0]), x1=ox(cl[1]); ctx.fillRect(x0,y,Math.max(1,x1-x0),Math.max(1,lh-1)); }
        }
        // the window you are looking at — min width so it stays findable when zoomed right in
        const wx0=ox(w0), wx1=ox(w1), ww=Math.max(3,wx1-wx0);
        ctx.fillStyle="rgba(255,255,255,0.16)"; ctx.fillRect(wx0,0,ww,SOVERB);
        ctx.strokeStyle="rgba(255,255,255,0.85)"; ctx.lineWidth=2; ctx.strokeRect(wx0+1,1,Math.max(3,ww-2),SOVERB-2);
        ux.overview={seqEnd:seqEnd,h:SOVERB};
      } else ux.overview=null;
    }
    // ruler ticks (full height)
    const span=w1-w0, step=span<=10?1:span<=30?2:span<=120?5:span<=300?15:span<=900?30:span<=1800?60:span<=3600?300:600;   // up to 10-min ticks: the lane zooms out to ~90 min
    ctx.fillStyle="#aeb6c4"; ctx.font="20px sans-serif"; ctx.textAlign="left"; ctx.strokeStyle="#222831"; ctx.lineWidth=1;
    for(let t=Math.ceil(w0/step)*step;t<=w1;t+=step){ const X=sx(t); ctx.beginPath();ctx.moveTo(X,SRB);ctx.lineTo(X,H);ctx.stroke(); ctx.fillText(fmtR(t),X+3,SOVERB+19); }   // ruler text sits below the overview strip
    // EVERY kept clip from the selected source in view → band across all tracks
    for(const k of V.segs){ if(k.type!=="kept"||k.sourceId!==s.sourceId||k.sourceEnd!<=w0||k.sourceStart!>=w1) continue;
      const x0=sx(Math.max(w0,k.sourceStart!)), x1=sx(Math.min(w1,k.sourceEnd!)), cur=(k===s);
      ctx.fillStyle = cur?"rgba(124,92,255,0.16)":"rgba(90,150,230,0.09)"; ctx.fillRect(x0,SRB,Math.max(1,x1-x0),H-SRB);
      ctx.strokeStyle = cur?"#7c5cff":"rgba(90,150,230,0.5)"; ctx.lineWidth=cur?2:1;
      ctx.beginPath();ctx.moveTo(x0,SRB);ctx.lineTo(x0,H);ctx.moveTo(x1,SRB);ctx.lineTo(x1,H);ctx.stroke();
      // pre-snap edit boundaries (raw word edges): mark + shade the band that snap/
      // carry added between the raw word edge and the actual (snapped) clip edge.
      if(LON("s_raw")){
        const rawMark=(srcT: number|null|undefined,edgeT: number)=>{ if(srcT==null||srcT<w0||srcT>w1) return; const mx=sx(srcT), ex=sx(edgeT);
          ctx.fillStyle="rgba(255,92,240,0.14)"; ctx.fillRect(Math.min(mx,ex),SRB,Math.abs(mx-ex),H-SRB);
          ctx.strokeStyle=RAWCOL; ctx.lineWidth=2; ctx.beginPath();ctx.moveTo(mx,SRB);ctx.lineTo(mx,H);ctx.stroke(); };
        rawMark(k.rawStart,k.sourceStart!);
        rawMark(k.rawEnd,k.sourceEnd!);
      }
    }
    // ── GAPS between a lane's audio segs. THREE KINDS, and the whole point of drawing them
    // differently is that they used to look identical (lib/fst/lane-gaps.ts GapKind):
    //
    //   redact    real audio masked in place. Editable: reveal it, drag its edges, ✕ to
    //             bring it back. Orange, hatched, struck through — "gone, but recoverable".
    //   spacing   a spread spacer. Source ran straight on; there is no audio under it, and
    //             resizing one side of a spread pair desyncs the speakers for good. Blue,
    //             flat, no strike — it reads as structure, not as removed content.
    //   irregular length and source jump disagree (a hand-resized spacer). Some audio is
    //             under it but we cannot say how much. Amber, dotted — "look at me".
    //
    // Palette is blue vs orange vs amber with distinct fills and glyphs — never colour alone,
    // and never red/green.
    //
    // The two non-redact kinds carry NO EDIT AFFORDANCES AT ALL: no ✕ is drawn, no reveal, and
    // srcEdgeInfo reports their gap as absent so a cut-line drag physically cannot travel into
    // them. Nothing refuses a gesture after the fact; the gesture simply isn't offered.
    if(EDIT) for(let i=0;i<NT;i++){
      const y0=SRB+i*bandH, yc=y0+(bandH-26)/2;
      for(const gap of gapsOn(ref,i,laneTaus[i]||[])){ const gl=gap.start, gr=gap.end;
        if(gr-gl<LANE_GAP_MIN_S||gr<w0||gl>w1) continue;                   // no real gap / out of view
        const a=sx(Math.max(w0,gl)), b=sx(Math.min(w1,gr)), wd=Math.max(2,b-a), bh=bandH-30;
        const E=1e-3;
        // REVEAL-on-interact: hovering this band, hovering its edge, or dragging its edge
        // drops the mask to near-clear and repaints the silenced audio underneath — so you
        // can place the edge on the real waveform (bad align data is usually why you're here,
        // so the tick marks can't be trusted; the audio can).
        const edgeHot=(IX.srcEdge&&IX.srcEdge.lane===i&&(Math.abs(IX.srcEdge.cut-gl)<E||Math.abs(IX.srcEdge.cut-gr)<E))
                    ||(IX.hoverSrcEdge&&IX.hoverSrcEdge.lane===i&&(Math.abs(IX.hoverSrcEdge.cut-gl)<E||Math.abs(IX.hoverSrcEdge.cut-gr)<E));
        const bandHot=!!(IX.hoverBand&&IX.hoverBand.lane===i&&Math.abs(IX.hoverBand.gl-gl)<E&&Math.abs(IX.hoverBand.gr-gr)<E);
        const st=GAP_STYLE[gap.kind];
        const reveal=!!(edgeHot||bandHot)&&gap.restorable;
        ctx.fillStyle=reveal?"rgba(12,14,19,0.10)":st.fill; ctx.fillRect(a,y0+4,wd,bh);
        // Reveal the masked audio under a redact so an edge can be placed on the real waveform
        // (bad align data is usually why you are here). The other kinds have nothing to reveal.
        if(reveal){ const wgl=Math.max(w0,gl), wgr=Math.min(w1,gr);
          const rg=rawGapSpan(ref,i,gl,gr);
          if(rg&&wgr>wgl&&gr>gl){ const span=(raw: number)=>rg.fL+(raw-gl)/(gr-gl)*(rg.fR-rg.fL);
            drawTiled(ctx,"sr",ref||"",String(i),span(wgl),span(wgr),sx(wgl),Math.max(1,sx(wgr)-sx(wgl)),srcBucket,y0+4,bandH-8,"rgba(165,176,196,0.9)",srcGain); } }
        if(st.hatch){ ctx.save(); ctx.beginPath(); ctx.rect(a,y0+4,wd,bh); ctx.clip();
          ctx.strokeStyle=reveal?"rgba(150,160,176,0.12)":st.hatch; ctx.lineWidth=1;
          for(let hx=a-bandH;hx<b+bandH;hx+=8){ ctx.beginPath(); ctx.moveTo(hx,y0+bandH-26); ctx.lineTo(hx+bh,y0+4); ctx.stroke(); }
          ctx.restore(); }
        ctx.strokeStyle=st.border; ctx.lineWidth=reveal?2:1.5; ctx.setLineDash(st.dash); ctx.strokeRect(a,y0+4,wd,bh); ctx.setLineDash([]);
        // Strikethrough means "content is gone from here" — true only of a redact.
        if(st.strike&&!reveal){ ctx.strokeStyle=st.strike; ctx.lineWidth=1; ctx.beginPath(); ctx.moveTo(a,yc); ctx.lineTo(b,yc); ctx.stroke(); }
        // ✕ DELETE: on band hover, a small circle-✕ in the top-left corner — one click restores
        // the WHOLE span (brings the audio back), vs dragging the edge all the way across. Its
        // hit rect (CSS px) is stashed so mousedown can test it before the edge/marquee gestures.
        if(bandHot && !gap.restorable && wd>34){        // hover explains itself; there is no control to offer
          ctx.fillStyle=st.label; ctx.font="12px -apple-system,sans-serif"; ctx.textAlign="left";
          ctx.fillText(st.hoverText, a+8, y0+18); }
        else if(bandHot && wd>34){
          const cx=a+16, cyy=y0+4+16, r=11;
          ctx.fillStyle="rgba(20,24,31,0.92)"; ctx.beginPath(); ctx.arc(cx,cyy,r,0,Math.PI*2); ctx.fill();
          ctx.strokeStyle="#ff9628"; ctx.lineWidth=1.5; ctx.stroke();
          ctx.strokeStyle="#ffb24e"; ctx.lineWidth=2; const dd=4.5;
          ctx.beginPath(); ctx.moveTo(cx-dd,cyy-dd); ctx.lineTo(cx+dd,cyy+dd); ctx.moveTo(cx+dd,cyy-dd); ctx.lineTo(cx-dd,cyy+dd); ctx.stroke();
          ux.delBtn={xCss:cx/DPR,yCss:cyy/DPR,rCss:(r+4)/DPR,lane:i,gl:gl,gr:gr};
          ctx.fillStyle="#ffb24e"; ctx.font="12px -apple-system,sans-serif"; ctx.textAlign="left";
          ctx.fillText("bring back", cx+r+6, cyy+4);
        } else if(wd>54&&!reveal){ ctx.fillStyle=st.label; ctx.font="12px -apple-system,sans-serif"; ctx.textAlign="center";
          ctx.fillText(st.name, (a+b)/2, y0+16); ctx.textAlign="left"; } }
    }
    // current clip waveform bright — the SAME grid tiles as the dim wave (identical shape),
    // recoloured over the clip's source span ∩ window. (Goes through drawTiled/tileKey now, so
    // the old hand-built key that dropped modeKey() — a peak/rms mixup — is gone.)
    if(s.type==="kept"){
      const a0=Math.max(w0,s.sourceStart), a1=Math.min(w1,s.sourceEnd!);
      if(a1>a0) for(let i=0;i<NT;i++){
        // The spectro lane already painted its whole window; the bright recolour is a
        // waveform and would just paint over it.
        if(spectroOn&&PB.spectroLane===i) continue;
        const y0=SRB+i*bandH;
        drawTiled(ctx,"s",ref||"",String(i),a0,a1,sx(a0),sx(a1)-sx(a0),srcBucket,y0+4,bandH-8,TRACKCOLS[i%TRACKCOLS.length],srcGain);
      }
    }
    // words in SOURCE time (covers cut material too): faint boundary tick + the word text
    // rendered below the part of the wave where it's spoken.
    updateZoomLabel();   // spx/srcBucket computed at the top of drawSrc
    // Words of THIS ref's sequence, k = its lane (srcWordsByRef). A comp playing from two
    // sequences overlays each one's words on its own lanes; a ref with no entry (standalone
    // narration/overdub ref) has none. Single sequence: srcWordsByRef[srcRef] IS srcWords.
    const wantWords=(LON("s_words")||LON("s_wordlines"));
    const SW=V.srcWordsByRef[ref||V.srcRef||""]||((!ref||ref===V.srcRef)?V.srcWords:[]);
    if(wantWords && spx>=WORD_MIN_PXPS && SW.length){
      const [lo,hi]=rangeIn(SW,w0,w1);
      if(LON("s_words")){ // a translucent strip at the bottom of each band to seat its words
        ctx.fillStyle="rgba(10,13,17,0.62)";
        for(let i=0;i<NT;i++){ const by=SRB+(i+1)*bandH; ctx.fillRect(0,by-24,c.width,24); } }
      ctx.font="17px -apple-system,sans-serif"; ctx.textAlign="left"; ctx.textBaseline="alphabetic"; ctx.lineWidth=1;
      const lastX=new Array(NT).fill(-1e9);
      for(let wi=lo;wi<hi;wi++){ const wd=SW[wi], bi=Math.min(NT-1,wd.k!|0), X=sx(wd.t);
        const y0=SRB+bi*bandH, by=SRB+(bi+1)*bandH;
        if(LON("s_wordlines")){ ctx.strokeStyle="rgba(190,208,235,0.5)"; ctx.beginPath(); ctx.moveTo(X,y0); ctx.lineTo(X,by); ctx.stroke(); }   // boundary tick, in its own band
        if(LON("s_words")){ if(X<lastX[bi]+6) continue; const t=wd.w||"";
          ctx.fillStyle=TRACKCOLS[bi%TRACKCOLS.length]; ctx.fillText(t, X+3, by-7); lastX[bi]=X+ctx.measureText(t).width+3; } }   // word under the part of its track where it's said
    } else if(wantWords && SW.length){
      ctx.fillStyle="#556"; ctx.font="14px sans-serif"; ctx.textAlign="right"; ctx.fillText("words hidden — zoom in", c.width-8, SRB-9); ctx.textAlign="left";
    }
    // ── per-track labeling (the labeled file) from /labels?track=N — one toggleable layer
    // per discovered kind (word|silence|noise|…), drawn as a filled span + edge ticks (the
    // cut points) within each track's band. Raw per-track (NOT the combined/intersected
    // fold view). Same data the lints judge on. Text off (s_words owns it).
    { const anyOn=PF.vocab.some(L=>LON(labelKey("src",L.kind)));
      if(anyOn && spx<WORD_MIN_PXPS){ ctx.fillStyle="#556"; ctx.font="14px sans-serif"; ctx.textAlign="right"; ctx.fillText("labels hidden — zoom in", c.width-8, SRB-26); ctx.textAlign="left"; }
      else if(anyOn) for(let i=0;i<NT;i++){
        const td=getLabels(i,ref); if(!td||!td.labels) continue;   // still in flight — nothing to say yet
        const y0=SRB+i*bandH+4, y1=SRB+(i+1)*bandH-26;  // above the word-text strip
        // A band with NO labels here is a DATA gap, not a dead layer — say so IN that band.
        // A labeling file covers a fixed span, so a stale/short one just ends, and a silent
        // blank band is indistinguishable from a broken overlay (it wasn't, 2026-07-29).
        if(!labelsInView(td.labels,w0,w1)){
          const last=td.labels.length?td.labels[td.labels.length-1].end:0;
          ctx.fillStyle="#6b7383"; ctx.font="13px -apple-system,sans-serif"; ctx.textAlign="left";
          ctx.fillText(td.labels.length
            ? "no labels in view on "+(names[i]||("track "+i))+" — this labeling ends at "+fmt(last)+" · re-run: just descript label"
            : "no label data for "+(names[i]||("track "+i))+" — run: just descript label",
            8, y0+38);
          continue; }
        drawLabels(ctx,"src",td.labels,sx,(a,b)=>b>=w0&&a<=w1,y0,y1,false);
      }
    }
    // ── COVERAGE check — the real guard against a stale labeling ────────────────────────
    // A labeling file covers a FIXED span, so a stale/short one doesn't error, it just ENDS:
    // every overlay past its last tile goes silently blank and reads as a broken layer (the
    // 2026-07-29 report — labels truncated to 0:00–20:00 of a 2h23m episode). So say it in
    // the header the moment ANY track's labeling stops short of the source, not only once
    // you scroll past the end. Glyph + words, no colour-only encoding.
    // The slack is RELATIVE (1% of the source, floor 15s) because a healthy labeling routinely
    // stops a second or two shy of the end. NOT because trailing silence goes untiled — tile.py's
    // _stitch pads the tail to the audio duration with a silence tile — but because this check
    // measures against `srcExtent` (max sourceEnd over the kept comp segs), which drifts as edits
    // land, while the server-side check measures against mediaRef.audio.duration, which is exactly
    // what _stitch pads to. Only a real truncation (20:00 of 2:22:53 = 86% missing) should speak up.
    if(PF.vocab.some(L=>LON(labelKey("src",L.kind)))||LON("s_free")){
      const slack=coverageSlack(srcExtent), short: string[]=[];   // shared with the server-side consumers — lib/label-coverage.ts
      for(let i=0;i<NT;i++){ const td=getLabels(i,ref); if(!td||!td.labels) continue;
        const to=td.labels.length?td.labels[td.labels.length-1].end:0;
        if(srcExtent-to>slack) short.push((names[i]||("track "+i))+" ends "+fmt(to)); }
      if(short.length) A("#srcname").textContent+=
        " · ⚠ labeling stops short of the "+fmt(srcExtent)+" source ("+short.join("; ")+") — re-run: just descript label";
    }
    // ── edge-freedom overlay (s_free) — independent of the kind layers; same /labels data
    if(LON("s_free")){
      if(spx<WORD_MIN_PXPS){ ctx.fillStyle="#556"; ctx.font="14px sans-serif"; ctx.textAlign="right"; ctx.fillText("edge freedom hidden — zoom in", c.width-8, SRB-44); ctx.textAlign="left"; }
      else for(let i=0;i<NT;i++){
        const td=getLabels(i,ref); if(!td||!td.labels) continue;
        const y0=SRB+i*bandH+4, y1=SRB+(i+1)*bandH-26;
        drawFreedom(ctx,td.labels,sx,(a,b)=>b>=w0&&a<=w1,y0,y1,spx>90);
      }
    }
    // playhead — independent source scrub/play when focused (yellow), else comp-locked (red)
    // active-problem range band (matches the fold lane)
    if(PR.probSrcRange){ const ax=sx(PR.probSrcRange[0]), bx=sx(PR.probSrcRange[1]);
      ctx.fillStyle="rgba(255,210,78,0.13)"; ctx.fillRect(ax,SRB,Math.max(2,bx-ax),H-SRB);
      ctx.strokeStyle="rgba(255,210,78,0.55)"; ctx.lineWidth=1.5; ctx.setLineDash([5,4]);
      ctx.strokeRect(ax,SRB,Math.max(2,bx-ax),H-SRB); ctx.setLineDash([]); }
    let phT: number|null=null, phCol="#ff5252";
    if(PB.srcFocus){ phT=PB.srcHead; phCol="#ffd24e"; }
    else if(s.type==="kept") phT=srcAnchor(s);   // same anchor the window is built from — the two playheads line up
    if(phT!=null && phT>=w0 && phT<=w1){ ctx.strokeStyle=phCol; ctx.lineWidth=2; ctx.beginPath(); ctx.moveTo(sx(phT),0); ctx.lineTo(sx(phT),H); ctx.stroke();
      ctx.fillStyle=phCol; ctx.beginPath(); ctx.moveTo(sx(phT)-5,0); ctx.lineTo(sx(phT)+5,0); ctx.lineTo(sx(phT),8); ctx.fill(); }
    // stash lane geometry (CSS px) + the cut points + per-lane tau spans so the drag handler
    // can map y→lane, snap to a cut line, and clamp the redact span to legal audio.
    ux.laneInfo={NT:NT,names:names,trackIds:trackIds,ref:ref,cssH:cssH,rulerCss:SRB/DPR,cuts:srcCuts,laneCuts:laneCuts,taus:laneTaus};
    // live preview while dragging a cut line. Direction = op: into the audio → ORANGE
    // "silence" band (redact); into the adjacent removed band → BLUE "restore" band (audio
    // comes back). Orange/blue + hatch reads without colour.
    if(EDIT&&IX.srcEdge&&IX.srcEdge.lane<NT){ const orig=IX.srcEdge.cut;
      const intoGap=dragIntoGap(IX.srcEdge);
      // a silence draws what the edit will cut (slivers folded in), a dashed tick where the pointer is
      const raw0=Math.min(orig,IX.srcEdge.pos), raw1=Math.max(orig,IX.srcEdge.pos);
      const sp=intoGap?null:silencePreview("redact",trackIds[IX.srcEdge.lane],names[IX.srcEdge.lane],raw0,raw1);
      const cut0=sp?Math.min(...sp.map((x)=>x.s0)):raw0, cut1=sp?Math.max(...sp.map((x)=>x.s1)):raw1;
      const a=sx(cut0), b=sx(cut1); const ly0=SRB+IX.srcEdge.lane*bandH;
      const fill=intoGap?"rgba(70,140,230,0.28)":"rgba(255,150,40,0.28)";
      const hatch=intoGap?"rgba(150,200,255,0.6)":"rgba(255,200,120,0.55)";
      const edge=intoGap?"#4a8de0":"#ff9628", lab=intoGap?"#7fb0ff":"#ffb24e";
      ctx.fillStyle=fill; ctx.fillRect(a,ly0+4,Math.max(2,b-a),bandH-30);
      ctx.save(); ctx.beginPath(); ctx.rect(a,ly0+4,Math.max(2,b-a),bandH-30); ctx.clip();
      ctx.strokeStyle=hatch; ctx.lineWidth=1.5;
      for(let hx=a-bandH;hx<b+bandH;hx+=9){ ctx.beginPath(); ctx.moveTo(hx,ly0+bandH-26); ctx.lineTo(hx+bandH-30,ly0+4); ctx.stroke(); } ctx.restore();
      ctx.strokeStyle=edge; ctx.lineWidth=2; ctx.strokeRect(a,ly0+4,Math.max(2,b-a),bandH-30);
      for(const [r,c] of [[raw0,cut0],[raw1,cut1]]){ if(Math.abs(r-c)<1e-3) continue;
        ctx.strokeStyle=edge; ctx.lineWidth=1; ctx.setLineDash([3,3]); ctx.beginPath(); ctx.moveTo(sx(r),ly0+4); ctx.lineTo(sx(r),ly0+bandH-26); ctx.stroke(); ctx.setLineDash([]); }
      const span=sp?sp.reduce((t,x)=>t+x.s1-x.s0,0):Math.abs(orig-IX.srcEdge.pos);
      ctx.fillStyle=lab; ctx.font="16px -apple-system,sans-serif"; ctx.textAlign="left";
      ctx.fillText((intoGap?"restore ":"silence ")+(names[IX.srcEdge.lane]||("track "+IX.srcEdge.lane))+" · "+span.toFixed(2)+"s", a+6, ly0+22); }
    // lane marquee selection band + fine-tune handles (blue, like the fold-lane marquee)
    if(EDIT&&SEL.laneSel&&SEL.laneSel.lane<NT&&SEL.laneSel.s1>w0&&SEL.laneSel.s0<w1){
      const a=sx(Math.max(w0,SEL.laneSel.s0)), b=sx(Math.min(w1,SEL.laneSel.s1)); const ly0=SRB+SEL.laneSel.lane*bandH;
      ctx.fillStyle="rgba(90,150,230,0.18)"; ctx.fillRect(a,ly0+4,Math.max(2,b-a),bandH-30);
      ctx.strokeStyle="#5a96e6"; ctx.lineWidth=2; ctx.strokeRect(a,ly0+4,Math.max(2,b-a),bandH-30);
      for(const X of [a,b]){ ctx.fillStyle="#7fb0ff"; ctx.fillRect(X-4,ly0+4,8,7); ctx.fillRect(X-4,ly0+bandH-33,8,7); }
      ctx.fillStyle="#7fb0ff"; ctx.font="16px -apple-system,sans-serif"; ctx.textAlign="left";
      ctx.fillText((SEL.laneSel.s1-SEL.laneSel.s0).toFixed(2)+"s selected", a+6, ly0+22);
      // what Silence will actually cut: an orange bar with end ticks under the selection
      const sp=silencePreview("silence-range",SEL.laneSel.trackRef??undefined,SEL.laneSel.name,SEL.laneSel.s0,SEL.laneSel.s1);
      ux.laneInfo.silencePv=sp;
      if(sp) for(const x of sp){ const p=sx(Math.max(w0,x.s0)), q=sx(Math.min(w1,x.s1)), y=ly0+bandH-31;
        ctx.fillStyle="#ff9628"; ctx.fillRect(p,y,Math.max(2,q-p),4); ctx.fillRect(p,y-5,2,9); ctx.fillRect(q-2,y-5,2,9); }
      updateSelBar(); }
    for(const d of soloDraws) d();   // last, over bands and handles
  }

  // ── per-track redact (op 2): grab a CUT LINE in one lane and drag it, exactly like the
  // top-bar cut-edge drag — but here it silences just that track from the cut to where you
  // release. The cut lines are the kept-clip boundaries (srcLaneInfo.cuts); the drag is
  // clamped to the tau on that lane containing the cut, so it can never cross into a gap.
  function srcLaneFromY(yCss: number){ if(!ux.laneInfo||!ux.laneInfo.NT||yCss<ux.laneInfo.rulerCss) return -1;
    const laneCss=(ux.laneInfo.cssH-ux.laneInfo.rulerCss)/ux.laneInfo.NT;
    const lane=Math.floor((yCss-ux.laneInfo.rulerCss)/laneCss); return (lane<0||lane>=ux.laneInfo.NT)?-1:lane; }
  // For a cut line on a lane, the drag geometry: the AUDIO extent to silence into, the GAP
  // (removed-band) extent to restore into on the OTHER side, and which side the gap is on.
  // gapDir>0 = gap to the right of the cut (drag right = restore), <0 = gap to the left, 0 =
  // no adjacent gap (silence either way). lo/hi is the full clamp range spanning both sides.
  function srcEdgeInfo(lane: number,cut: number){
    const ts=(((ux.laneInfo!.taus&&ux.laneInfo!.taus[lane])||[]).slice()).sort((a,b)=>a[0]-b[0]); const E=1e-3;
    // A LOCKED gap is not a gap for gesture purposes. `gapDir` is what lets the handle travel
    // past its own clip and into the neighbouring space, and travelling into a spread spacer
    // is the one gesture that silently desyncs the tracks (there is no audio under it to
    // restore, and shrinking one side of a pair never closes the transaction). Reporting the
    // gap as absent clamps the drag to the audio tau, so the restore direction simply does not
    // exist there — no refusal to explain, nothing to undo. Redacting INTO the audio is
    // untouched: that is length-preserving and always legal.
    // (Gap kinds go by position, so sorting `ts` keeps them right only because the spans
    // already arrive in order.)
    const gaps=gapsOn(ux.laneInfo!.ref,lane,ts);
    let leftTau: number[]|null=null,rightTau: number[]|null=null,interior: number[]|null=null,li=-1,ri=-1;
    for(let i=0;i<ts.length;i++){ const sp=ts[i];
      if(Math.abs(sp[1]-cut)<E){leftTau=sp;li=i;}
      if(Math.abs(sp[0]-cut)<E){rightTau=sp;ri=i;}
      if(sp[0]+E<cut&&cut<sp[1]-E)interior=sp; }
    if(interior) return {lane,cut,lo:interior[0],hi:interior[1],gapDir:0};
    if(leftTau&&rightTau) return {lane,cut,lo:leftTau[0],hi:rightTau[1],gapDir:0};   // two clips meet, no gap
    if(leftTau){ const nxt=gaps[li]; const gap=!!nxt&&(nxt.end-cut>LANE_GAP_MIN_S)&&nxt.restorable;  // audio left, maybe gap right
      return {lane,cut,lo:leftTau[0],hi:gap?nxt.end:cut,gapDir:gap?1:0}; }
    if(rightTau){ const prv=gaps[ri-1]; const gap=!!prv&&(cut-prv.start>LANE_GAP_MIN_S)&&prv.restorable; // audio right, maybe gap left
      return {lane,cut,lo:gap?prv.start:cut,hi:rightTau[1],gapDir:gap?-1:0}; }
    return null;
  }
  // nearest cut line under (xCss,yCss) this lane can act on, or null.
  function srcEdgeHit(xCss: number,yCss: number,width: number){ if(!EDIT||!ux.laneInfo||IX.srcW1<=IX.srcW0) return null;
    const lane=srcLaneFromY(yCss); if(lane<0) return null;
    const cuts=(ux.laneInfo.laneCuts&&ux.laneInfo.laneCuts[lane])||ux.laneInfo.cuts||[]; if(!cuts.length) return null;
    const t=IX.srcW0+xCss/width*(IX.srcW1-IX.srcW0), hsec=SRC_HANDLE_PX/width*(IX.srcW1-IX.srcW0);
    let best: ReturnType<typeof srcEdgeInfo>=null,bd=hsec;
    for(const cut of cuts){ const d=Math.abs(t-cut); if(d<=bd){ const info=srcEdgeInfo(lane,cut); if(info){ bd=d; best=info; } } }
    if(best){ const r=roomAround(spedInSource(V.segs,ux.laneInfo.ref),best.cut); if(!r) return null;   // up to a sped clip, never into it
      best.lo=Math.max(best.lo,r[0]); best.hi=Math.min(best.hi,r[1]); if(best.hi-best.lo<SRC_MIN) return null; }
    return best; }
  // the REMOVED band under (xCss,yCss) — the reveal + ✕-delete target. Null if the point
  // isn't inside one of this lane's silenced gaps.
  function srcBandHit(xCss: number,yCss: number,width: number){ if(!EDIT||!ux.laneInfo||IX.srcW1<=IX.srcW0) return null;
    const lane=srcLaneFromY(yCss); if(lane<0) return null;
    const t=IX.srcW0+xCss/width*(IX.srcW1-IX.srcW0), sped=spedInSource(V.segs,ux.laneInfo.ref);
    for(const {start:gl,end:gr} of gapsOn(ux.laneInfo.ref,lane,(ux.laneInfo.taus&&ux.laneInfo.taus[lane])||[])){
      if(gr-gl<LANE_GAP_MIN_S||sped.some(([a,b])=>a<gr&&b>gl)) continue;   // its ✕ would bring audio back under a sped clip
      if(t>gl&&t<gr) return {lane:lane,gl:gl,gr:gr}; }
    return null; }
  // For a removed band [gl,gr] (seq clock) on `lane`, the underlying RAW file span [fL,fR] —
  // read from the centralized reverse-redact extraction (V.removedSpans, lib/fst/removed-spans).
  // The extractor reconstitutes the raw span for the start/end base cases too (a redact to the
  // very end / from the very start), which the old scene bracket-walk couldn't. null when no
  // removed span covers the band, or its raw is unanchored (a whole-clip silence).
  function rawGapSpan(ref: string | null, lane: number, gl: number, gr: number){
    const perRef=V.removedSpans[ref||""]; const spans=perRef?perRef[lane]:undefined;
    if(!spans||!spans.length) return null;
    const mid=(gl+gr)/2, E=0.03;
    for(const s of spans){ if(mid>=s.seq[0]-E&&mid<=s.seq[1]+E) return s.raw?{fL:s.raw[0],fR:s.raw[1]}:null; }
    return null; }
  function srcEdgeMove(e: MouseEvent){ if(!IX.srcEdge)return; const rect=A("#src").getBoundingClientRect();
    const t=IX.srcW0+(e.clientX-rect.left)/rect.width*(IX.srcW1-IX.srcW0);
    IX.srcEdge.pos = Math.max(IX.srcEdge.lo,Math.min(IX.srcEdge.hi,t));  // clamp to the tau containing the cut
    if(Math.abs(IX.srcEdge.pos-IX.srcEdge.cut)>0.005) IX.srcEdge.moved=true; drawSrc(); }
  function srcEdgeUp(){ window.removeEventListener("mousemove",srcEdgeMove); window.removeEventListener("mouseup",srcEdgeUp);
    const d=IX.srcEdge; IX.srcEdge=null; IX.hoverSrcEdge=null; if(!d){ drawSrc(); return; }
    const s0=asSeq(Math.min(d.cut,d.pos)), s1=asSeq(Math.max(d.cut,d.pos));   // the source panel's x-axis is sequence time
    if(!d.moved||s1-s0<SRC_MIN){ drawSrc(); return; }         // no real drag = a click; let focus/seek handle it
    IX.srcClickGuard=true;                                       // swallow the trailing click
    drawSrc();
    const sp=(ux.laneInfo&&ux.laneInfo.names&&ux.laneInfo.names[d.lane])||("track "+d.lane);
    const tref=(ux.laneInfo&&ux.laneInfo.trackIds&&ux.laneInfo.trackIds[d.lane])||undefined;
    // direction decides the op: dragging INTO the adjacent removed band (the gap side) brings
    // audio back (restore); dragging into the audio silences it (redact). The reverse gesture.
    // The commit dispatches through the command table (handled in edits-controller.ts): restore via
    // edit.restoreTrack, silence via edit.redactTrack carrying coord:"sequence" (source-panel
    // cut-line drag → s0/s1 are sequence/x-axis time).
    if(dragIntoGap(d)) exec("edit.restoreTrack",{speaker:sp,ref:tref,s0:s0,s1:s1,okMsg:"restored "+sp+" "+fmt(s0)+"–"+fmt(s1)+" ("+(s1-s0).toFixed(2)+"s)"});
    else exec("edit.redactTrack",{speaker:sp,ref:tref,s0:s0,s1:s1,okMsg:"silenced "+sp+" "+fmt(s0)+"–"+fmt(s1)+" ("+(s1-s0).toFixed(2)+"s)",coord:"sequence"}); }

  const widget: Widget = {
    id: "source-lane",
    // Source-lane DOM wiring lives here at mount (moved verbatim from main.ts): the #src canvas
    // click (focus/scrub + top-lane follow), the EDIT-only hover/mousedown gestures (cut-line
    // edge drag + lane marquee), the dblclick audition, and the wheel zoom/pan. drawSrc is this
    // widget's own method; the transport functions (focusSrc/srcStartAt/followTopFromSrc/audition)
    // and the marquee handlers (selMove/selUp) arrive via deps.
    mount(){
      // ── source-panel focus + source transport ──
      // focusSrc/srcStartAt/followTopFromSrc live in widgets/transport.ts; the click
      // handler below calls them through the deps.
      // overview strip → jump the source window anywhere in the sequence. Read-only navigation,
      // so it is wired outside the EDIT gate. focusSrc is mandatory: without focus the window is
      // pinned to the comp playhead and would snap straight back.
      const overviewSeek=(e: MouseEvent)=>{ const ov=ux.overview; if(!ov) return false;
        const rect=A("#src").getBoundingClientRect(); const yCss=e.clientY-rect.top;
        if(yCss>=SOVER_CSS) return false;
        const t=Math.max(0,Math.min(ov.seqEnd,(e.clientX-rect.left)/rect.width*ov.seqEnd));
        focusSrc(t); PB.srcCenter=asSeq(t); drawSrc(); return true; };
      A("#src").addEventListener("click",(e: MouseEvent)=>{ if(IX.srcClickGuard){ IX.srcClickGuard=false; return; }   // a drag-redact just happened — not a seek
        if(overviewSeek(e)) return;
        { const r0=A("#src").getBoundingClientRect(), x=e.clientX-r0.left, y=e.clientY-r0.top;
          const hit=ux.soloBtns.findIndex((b)=>b&&x>=b.x0&&x<=b.x1&&y>=b.y0&&y<=b.y1);
          if(hit>=0){ toggleSolo(hit); return; } }
        if(IX.srcW1<=IX.srcW0)return; const rect=A("#src").getBoundingClientRect();
        const t=IX.srcW0+(e.clientX-rect.left)/rect.width*(IX.srcW1-IX.srcW0);
        if(!PB.srcFocus){ focusSrc(t); }                            // first click = take focus + drop playhead
        else { PB.srcHead=asSeq(Math.max(0,t)); if(PB.srcPlaying) srcStartAt(PB.srcHead); drawSrc(); }   // scrub
        followTopFromSrc(t); });
      // drag along the strip to sweep the window; pointer cursor so it reads as clickable
      A("#src").addEventListener("mousedown",(e: MouseEvent)=>{ if(!overviewSeek(e)) return; e.preventDefault();
        const mv=(m: MouseEvent)=>{ overviewSeek(m); };
        const up=()=>{ window.removeEventListener("mousemove",mv); window.removeEventListener("mouseup",up); };
        window.addEventListener("mousemove",mv); window.addEventListener("mouseup",up); });
      A("#src").addEventListener("mousemove",(e: MouseEvent)=>{ if(!ux.overview) return;
        const rect=A("#src").getBoundingClientRect(); if(e.clientY-rect.top<SOVER_CSS) A("#src").style.cursor="pointer"; });
      if(EDIT){
        // hover → ew-resize cursor + highlight the cut line (discoverable, like the top bar)
        A("#src").addEventListener("mousemove",(e: MouseEvent)=>{ if(IX.srcEdge)return; const rect=A("#src").getBoundingClientRect();
          const xCss=e.clientX-rect.left, yCss=e.clientY-rect.top;
          if(ux.overview&&yCss<SOVER_CSS) return;   // overview strip owns the cursor up there
          const h=srcEdgeHit(xCss,yCss,rect.width);
          const band=srcBandHit(xCss,yCss,rect.width);
          // pointer when over the ✕ (its rect was stashed on the last frame's hovered band)
          let overDel=false; if(band&&ux.delBtn&&ux.delBtn.lane===band.lane){ const dx=xCss-ux.delBtn.xCss, dy=yCss-ux.delBtn.yCss; overDel=dx*dx+dy*dy<=ux.delBtn.rCss*ux.delBtn.rCss; }
          A("#src").style.cursor=overDel?"pointer":h?"ew-resize":"";
          A("#src").title=srcLaneFromY(yCss)>=0&&!roomAround(spedInSource(V.segs,ux.laneInfo?.ref),IX.srcW0+xCss/rect.width*(IX.srcW1-IX.srcW0))?SPED_WHY:"";
          const edgeCh=(!!h)!==(!!IX.hoverSrcEdge)||(h&&IX.hoverSrcEdge&&(h.lane!==IX.hoverSrcEdge.lane||Math.abs(h.cut-IX.hoverSrcEdge.cut)>1e-3));
          const bandCh=(!!band)!==(!!IX.hoverBand)||(band&&IX.hoverBand&&(band.lane!==IX.hoverBand.lane||Math.abs(band.gl-IX.hoverBand.gl)>1e-3||Math.abs(band.gr-IX.hoverBand.gr)>1e-3));
          if(edgeCh||bandCh){ IX.hoverSrcEdge=h; IX.hoverBand=band; drawSrc(); } });
        // leaving the panel clears the hover reveal / ✕ so they don't stick
        A("#src").addEventListener("mouseleave",()=>{ if(IX.srcEdge)return; let ch=false;
          if(IX.hoverSrcEdge){ IX.hoverSrcEdge=null; ch=true; } if(IX.hoverBand){ IX.hoverBand=null; ch=true; }
          A("#src").style.cursor=""; if(ch) drawSrc(); });
        A("#src").addEventListener("mousedown",(e: MouseEvent)=>{ if(SY.frozen)return; const rect=A("#src").getBoundingClientRect();
          const xCss=e.clientX-rect.left, yCss=e.clientY-rect.top;
          // ✕ delete → restore the whole removed band (bring the silenced audio back), one click.
          if(ux.delBtn){ const dx=xCss-ux.delBtn.xCss, dy=yCss-ux.delBtn.yCss;
            if(dx*dx+dy*dy<=ux.delBtn.rCss*ux.delBtn.rCss){ e.preventDefault(); const d=ux.delBtn;
              const sp=(ux.laneInfo&&ux.laneInfo.names&&ux.laneInfo.names[d.lane])||("track "+d.lane);
              const tref=(ux.laneInfo&&ux.laneInfo.trackIds&&ux.laneInfo.trackIds[d.lane])||undefined;
              IX.srcClickGuard=true; IX.hoverBand=null; ux.delBtn=null; drawSrc();
              exec("edit.restoreTrack",{speaker:sp,ref:tref,s0:asSeq(d.gl),s1:asSeq(d.gr),okMsg:"restored "+sp+" "+fmt(d.gl)+"–"+fmt(d.gr)+" ("+(d.gr-d.gl).toFixed(2)+"s)"});
              return; } }
          // active lane selection's fine-tune handles win over the cut lines
          if(SEL.laneSel&&IX.srcW1>IX.srcW0&&srcLaneFromY(yCss)===SEL.laneSel.lane){
            const hsec=SRC_HANDLE_PX/rect.width*(IX.srcW1-IX.srcW0), t=IX.srcW0+xCss/rect.width*(IX.srcW1-IX.srcW0);
            for(const k of [["t0","s0"],["t1","s1"]] as const){ if(Math.abs(t-SEL.laneSel[k[1]])<=hsec){ e.preventDefault();
              IX.selDrag={kind:"lane",mode:k[0],lane:SEL.laneSel.lane,armed:true,startX:e.clientX};
              window.addEventListener("mousemove",selMove); window.addEventListener("mouseup",selUp); return; } } }
          const h=srcEdgeHit(xCss,yCss,rect.width);
          if(h){ IX.srcEdge={lane:h.lane,lo:h.lo,hi:h.hi,cut:h.cut,pos:h.cut,moved:false,gapDir:h.gapDir||0};
            window.addEventListener("mousemove",srcEdgeMove); window.addEventListener("mouseup",srcEdgeUp); e.preventDefault(); return; }
          // lane body: arm a marquee (selection after 4px; else the trailing click focuses/seeks)
          const lane=srcLaneFromY(yCss); if(lane<0||IX.srcW1<=IX.srcW0)return;
          const at=IX.srcW0+xCss/rect.width*(IX.srcW1-IX.srcW0);
          if(!roomAround(spedInSource(V.segs,ux.laneInfo?.ref),at)){ exec("sel.clear"); return; }   // a sped clip's stretch
          IX.selDrag={kind:"lane",mode:"new",lane:lane,anchor:at,armed:false,startX:e.clientX};
          window.addEventListener("mousemove",selMove); window.addEventListener("mouseup",selUp); });
      }
      A("#src").addEventListener("dblclick",(e: MouseEvent)=>{ if(IX.srcW1<=IX.srcW0)return; const rect=A("#src").getBoundingClientRect();
        const t=IX.srcW0+(e.clientX-rect.left)/rect.width*(IX.srcW1-IX.srcW0);
        // Double-click plays from here on the source transport: the playhead moves and Space
        // stops it (a detached audition clip showed no head and had no stop). ⌥ solos the lane
        // under the pointer first.
        const lane=e.altKey?srcLaneFromY(e.clientY-rect.top):-1;
        if(lane>=0&&PB.soloTrack!==lane) toggleSolo(lane);
        focusSrc(Math.max(0,t)); srcStartAt(Math.max(0,t)); });
      A("#src").addEventListener("wheel",(e: WheelEvent)=>{ e.preventDefault(); if(IX.srcW1<=IX.srcW0)return;
        if(!PB.srcFocus) focusSrc(null);
        if(e.shiftKey||e.ctrlKey||e.metaKey){
          const rect=A("#src").getBoundingClientRect(); const cssX=e.clientX-rect.left; const tAt=IX.srcW0+cssX/rect.width*(IX.srcW1-IX.srcW0);
          PB.srcPxps=Math.max(0.25,Math.min(6000,PB.srcPxps*Math.exp(-e.deltaY*0.0015)));   // floor 0.25 px/s: ~90 min across a 1400px lane (was 2 = ~12 min); peaks bottom out at 1 bin/s, plenty at that width
          const span=Math.max(0.5,(A("#src").clientWidth||1000)/PB.srcPxps); PB.srcCenter=asSeq(Math.max(0,tAt-(cssX/rect.width-0.5)*span));   // zoom around cursor (tAt on the seq clock)
        } else { const d=(Math.abs(e.deltaX)>Math.abs(e.deltaY)?e.deltaX:e.deltaY); PB.srcCenter=asSeq(Math.max(0,PB.srcCenter+d/PB.srcPxps)); }
        drawSrc();
      },{passive:false});
    },
  };
  return { widget, drawSrc, laneInfo: ()=>ux.laneInfo };
}
