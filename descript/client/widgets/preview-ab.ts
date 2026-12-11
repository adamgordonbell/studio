// client/widgets/preview-ab.ts — the pre-commit A/B redact-audition mixer.
//
// PREVIEW_MIX: a redact PREVIEWS as a Web Audio gain DIP over immutable per-lane buffers (no /edit
// write), so a human can hear the mix with/without a redact before committing. Owns the `pv` module
// holder (the WebAudio context + player + buffer cache + the hovered row) and the row-local a/s/d
// keyboard — all preview-local plumbing. Leans on the two shared LEAF modules (not widgets):
// preview-schedule.ts (pure schedule math) and preview-player.ts (WebAudio wiring + buffer LRU),
// imported directly. Reads the view slice (V.refTracks/V.segs) straight from ../store.js.
//
// Inbound (main.ts -> widget): plain imports of the returned methods. main.ts calls
// pvRecheckHint from its optimistic-confirm path (the "previewed as a level dip; committed as a
// spacer" recheck hint), and the frozen __previewAB test hook delegates to
// pvPreviewable/pvVariants/pvPlay/pvPrimarySpeaker/pvLaneForSpeaker (hook shape stays in main.ts).
// The widget REGISTERS the `preview.addABButton` command itself (id + {td,tr,i} arg shape frozen —
// the problems widget execs it), replacing main.ts's stub.
//
// Outbound (widget -> the rest of the client), via the typed `deps` object: editMsg
// (edits-controller.ts), audition (the transport's server-window fallback), opInvalidatesPeaks
// (main.ts), plus the two pure classifiers isRedact/probKey that live in widgets/problems.ts —
// main.ts imports them there and passes them through, since a widget never imports another widget.
//
// This module joins the STRICT tsconfig program (client/tsconfig.check.json). The bodies below are
// the verbatim main.ts functions; only minimal honest annotations were added to satisfy strict (a
// PvVariant type for the accumulator arrays, the imported TrackWindowSlices/RedactSpan types, non-null
// narrowings the sole callers already guarantee, and honest string|null typing on the speaker helpers
// — pv.hover holds the hovered ROW, not the index its old annotation claimed). No logic was restructured.

import { store } from "../store.js";
import { rowRedactsOnSeq, type LintRowLike } from "../store.js";
import { plus, later, asSeq, type SeqT } from "../time.js";
import { type Widget, type Ctx } from "../registry.js";
import { buildPreviewSchedule, bufferKey as pvBufferKey,
  type TrackWindowSlices, type RedactSpan } from "../preview-schedule.js";
import { PreviewPlayer, PreviewBufferCache } from "../preview-player.js";

// PREVIEW_MIX = true → client Web Audio preview mixer (A/B audition on redact rows +
// per-lane /audition fetch). false → server-window audio only; A/B affordance hidden.
// Rollback is this flip (preview persists nothing — plan line 260). Kills the mixer for
// every region at once. The "redact previews as a level dip, commits as a spacer" recheck
// hint (below) is gated on the same flag until the equivalence is proven.
const PREVIEW_MIX = true;
const PV_PAD=5;          // ±5s window around the edit site

// An A/B variant: [0]=no-op, then one redact per target speaker. The dip spans are SEQUENCE
// time: the window is one stretch of the sequence with every lane mixed over it, so a
// speaker's own track time (what the redact itself takes) is the wrong axis here — on a
// project with spacers it is seconds to minutes away from where that audio plays.
type PvVariant = { label: string; spans: { speaker: string; s0: SeqT; s1: SeqT }[] };

export interface PreviewDeps {
  /** hint on the #hint line (main.ts editMsg); bad=true recolours it red */
  editMsg: (msg: string, bad?: boolean) => void;
  /** server-window audition fallback when the mixer's decode/fetch fails (main.ts audition) */
  audition: (s0: number, s1: number, ref?: string) => void;
  /** does this op invalidate the peak tiles (main.ts opInvalidatesPeaks) — for the recheck hint */
  opInvalidatesPeaks: (op: unknown) => boolean;
  /** loud-cut-with-redact classifier (widgets/problems.ts isRedact) */
  isRedact: (i: LintRowLike) => boolean;
  /** stable per-finding identity key, used as the buffer-cache site id (widgets/problems.ts probKey) */
  probKey: (i: LintRowLike) => string;
}

export interface PreviewWidget {
  widget: Widget;
  pvRecheckHint: (opType: string) => string;
  pvPreviewable: (i: LintRowLike) => boolean;
  pvVariants: (i: LintRowLike) => PvVariant[];
  pvPlay: (i: LintRowLike, variant: PvVariant) => void;
  pvPrimarySpeaker: (i: LintRowLike) => string | null;
  pvLaneForSpeaker: (speaker: string | null | undefined) => { ref: string; trackIdx: number; trackCount: number } | null;
}

export function createPreviewAB(deps: PreviewDeps): PreviewWidget {
  const { editMsg, audition, opInvalidatesPeaks, isRedact, probKey } = deps;
  const V = store.state.view;

  // The honest caveat (plan 262–263; 10-audio §fidelity): a redact PREVIEWS as a gain
  // envelope (level dip) but COMMITS as a structural gain:0 spacer tau. Audibly identical
  // (zeros either way), but only ASSERTED equivalent until proven — so surface a one-line
  // recheck hint on each redact-family commit. Fires only for redact/silence-range, only
  // while PREVIEW_MIX is on (flip the flag once the equivalence is proven → hint disappears).
  function pvRecheckHint(opType: string){
    return (PREVIEW_MIX && opInvalidatesPeaks(opType) && (opType==="redact"||opType==="silence-range"))
      ? "  ·  previewed as a level dip; committed as a spacer — recheck the seam" : "";
  }

  // ── client preview mixer (PREVIEW_MIX): pre-commit A/B redact audition ──
  // The mixer fetches ONE /audition per lane (&track=i), decodes to AudioBuffers, and
  // schedules them with a per-lane GainNode (1/√N mix scale) so a redact previews as a
  // gain DIP over the same immutable buffers — no /edit write. Pure schedule math lives
  // in preview-schedule.ts; the Web Audio wiring + buffer LRU in preview-player.ts.
  // Preview-player plumbing (WebAudio context + player + buffer cache + the hovered row).
  // Rich, non-JSON handles (AudioContext, class instances) — a module holder, never the store.
  const pv: {
    ctx: AudioContext | null;
    player: PreviewPlayer | null;
    cache: PreviewBufferCache | null;
    hover: LintRowLike | null;
  } = { ctx: null, player: null, cache: null, hover: null };
  function pvEnsureAudio(){
    if(!pv.ctx){
      const AC=window.AudioContext||window.webkitAudioContext; if(!AC) return null;
      pv.ctx=new AC(); pv.player=new PreviewPlayer(pv.ctx); pv.cache=new PreviewBufferCache(pv.ctx);
    }
    if(pv.ctx.state==="suspended"&&pv.ctx.resume) void pv.ctx.resume(); // best effort: resume only fails on a closed context
    return pv.ctx;
  }
  // speaker → {ref, trackIdx, trackCount}. Scans refTracks (same lane order as /audition&track=i
  // and the server's /peaks&track= branch). null when the speaker isn't a client-side lane
  // (standalone-ref comps carry lanes only from server sourcing — per-region fallback: skip).
  function pvLaneForSpeaker(speaker: string | null | undefined){
    for(const ref in V.refTracks){ const names=V.refTracks[ref]||[]; const idx=names.indexOf(speaker as string);
      if(idx>=0) return {ref:ref, trackIdx:idx, trackCount:names.length}; }
    return null;
  }
  function pvPrimarySpeaker(i: LintRowLike): string | null { return (i.speaker || (Array.isArray(i.mutes)&&i.mutes[0]&&i.mutes[0].speaker) || null); }
  function pvIsRedactFamily(i: LintRowLike){ return isRedact(i) || ((i.rule==="tau-crosstalk"||i.rule==="tau-continuer") && Array.isArray(i.mutes) && i.mutes.length>0); }
  function pvPreviewable(i: LintRowLike){ if(!PREVIEW_MIX||!pvIsRedactFamily(i)) return false; const sp=pvPrimarySpeaker(i); return !!(sp&&pvLaneForSpeaker(sp)); }
  // The A/B variants for a row: [0]=no-op, then one redact per target speaker.
  function pvVariants(i: LintRowLike){
    const out: PvVariant[]=[{label:"no redact",spans:[]}];
    for(const r of rowRedactsOnSeq(i, isRedact(i))) out.push({label:"redact "+r.speaker,spans:[r]});
    return out;
  }
  // Conservative per-region speed gate: Web Audio playbackRate shifts pitch, so a window
  // overlapping a speed≠1 kept segment (same ref) is not mixer-safe (07 §playbackRate).
  // The podcast corpus speeds only silence, so this never trips on a redact — but gate anyway.
  function pvWindowHasSpeed(ref: string, s0: SeqT, s1: SeqT){
    return (V.segs||[]).some(s=>s&&s.type==="kept"&&s.sourceId===ref&&s.speed&&s.speed!==1&&s.sourceStart!=null&&s.sourceEnd!=null&&s.sourceEnd>s0&&s.sourceStart<s1);
  }
  // Play one A/B variant for a finding row. Fetch+decode all lanes over the padded window,
  // build the schedule (redacts = the variant's dip spans), and play. Writes NOTHING.
  function pvPlay(i: LintRowLike, variant: PvVariant){
    const lane=pvLaneForSpeaker(pvPrimarySpeaker(i)); if(!lane){ editMsg("preview unavailable here",true); return; }
    const ref=lane.ref, N=lane.trackCount;
    const all=pvVariants(i).flatMap(v=>v.spans);
    if(all.length===0){ editMsg("preview unavailable here — this span is not on the timeline",true); return; }
    let lo=all[0].s0, hi=all[0].s1;
    for(const sp of all){ if(sp.s0<lo)lo=sp.s0; if(sp.s1>hi)hi=sp.s1; }
    const s0=later(asSeq(0),plus(lo,-PV_PAD)), s1=plus(hi,PV_PAD), windowDur=s1-s0;
    if(windowDur<=0){ editMsg("preview span empty",true); return; }
    if(pvWindowHasSpeed(ref,s0,s1)){ editMsg("preview unavailable here (speed region) — commit to hear",true); return; }
    if(!pvEnsureAudio()){ editMsg("no Web Audio — preview unavailable",true); return; }
    const siteId=(typeof probKey==="function"?probKey(i):(""+lo+"_"+hi));
    editMsg("▶ "+variant.label+"…");
    pv.cache!.ensure(ref, siteId, s0, s1, N).then(function(laneBufs){
      // laneBufs: Map<trackIdx, AudioBuffer> → keyed map for the player.
      const bufMap=new Map<string, AudioBuffer>(); const windowSlices: TrackWindowSlices[]=[];
      for(let k=0;k<N;k++){ const key=pvBufferKey(ref,k);
        if(laneBufs.has(k)) bufMap.set(key, laneBufs.get(k)!);
        windowSlices.push({trackIdx:k, bufferKey:key, slices:[{srcOffset:0, destTime:0, dur:windowDur, speed:1}]});
      }
      const redacts: RedactSpan[]=[];
      // A redact silences a lane of THIS ref's mix. Looking the speaker up across every ref
      // could return another sequence's lane index (a comp with two sequences), silencing the
      // wrong mic in this window; a speaker with no lane here has nothing to silence.
      for(const sp of variant.spans){ const k=(V.refTracks[ref]||[]).indexOf(sp.speaker); if(k<0)continue;
        redacts.push({trackIdx:k, s0:sp.s0-s0, s1:sp.s1-s0}); }
      const schedule=buildPreviewSchedule({windowSlices:windowSlices, windowDur:windowDur, trackCount:N, redacts:redacts});
      pv.player!.play(schedule, bufMap);
    }).catch(function(_err){
      // Decode/network failure → drop the mixer for this region, fall back to server audition.
      editMsg("preview fell back to server window",false);
      audition(s0, s1, ref);
    });
  }
  // Attach the A/B button (and hover binding) to a finding row. Renders whenever PREVIEW_MIX
  // is on and the row is a previewable redact-family finding — INDEPENDENT of edit mode, since
  // preview writes nothing (so read-only boots can A/B too). Cycles no-op → redact → other.
  function pvAddABButton(td3: HTMLElement, tr: HTMLElement, i: LintRowLike){
    if(!pvPreviewable(i)) return;
    const vs=pvVariants(i); if(vs.length<2) return;
    let vi=0;
    const b=document.createElement("button"); b.className="redactact pvab"; b.textContent="▶ A/B";
    b.title="hear the mix with/without this redact — preview only, writes nothing (keys while hovered: a=no-op, s=redact this"+(vs.length>2?", d=other":"")+")";
    b.onclick=ev=>{ ev.stopPropagation(); pvPlay(i, vs[vi%vs.length]); vi++; };
    if(!td3.querySelector("button")) td3.appendChild(document.createElement("br"));
    td3.appendChild(b);
    tr.addEventListener("mouseenter",()=>{ pv.hover=i; });
    tr.addEventListener("mouseleave",()=>{ if(pv.hover===i) pv.hover=null; });
  }

  const widget: Widget = {
    id: "preview",
    // Row-local keyboard (a=no-op, s=redact this, d=other) while a redact row is hovered.
    // Space stays transport play/pause (not reused). Gated on a hovered-row ref. This
    // document-level listener is preview-local plumbing, so it registers here at mount.
    // __pvHover lives in the pv module holder (declared above) as pv.hover.
    mount(_ctx: Ctx){
      document.addEventListener("keydown",function(e){
        if(!PREVIEW_MIX||!pv.hover) return;
        const t=e.target as HTMLElement|null; if(t&&(t.tagName==="INPUT"||t.tagName==="TEXTAREA"||t.isContentEditable)) return;
        const map: Record<string, number>={a:0,s:1,d:2}; if(!(e.key in map)) return;
        const vs=pvVariants(pv.hover); const idx=map[e.key]; if(idx>=vs.length) return;
        e.preventDefault(); pvPlay(pv.hover, vs[idx]);
      });
    },
    commands: [
      // Pre-commit A/B audition button on a finding row — the problems widget execs this with
      // {td,tr,i} as it renders each redact-family row. Id + arg shape frozen.
      { id:"preview.addABButton", run(arg){ pvAddABButton(arg.td,arg.tr,arg.i); } },
    ],
  };
  return { widget, pvRecheckHint, pvPreviewable, pvVariants, pvPlay, pvPrimarySpeaker, pvLaneForSpeaker };
}
