// client/widgets/transport.ts — the playback transport widget.
//
// Owns the PB store slice (both transports' playhead/windows/follow/rate + source focus/pan/zoom)
// and the `media` module holder (the two HTMLAudioElement + object-URL handles that stay OUT of
// the store — DOM/resource handles, not JSON-ish state). Moves the play/pause/window-loading/
// follow/status family VERBATIM out of main.ts: setRate, loadAudioWindow/setPlayBtn/startAt/
// togglePlay (comp transport), loadSrcWindow/srcStartAt/srcTogglePlay/focusSrc/unfocusSrc
// (source transport + panel focus), curRef/audition, dropAudioWindows, srcToComp/followTopFromSrc,
// updateStatus, doGoto, and the rAF `tick()` loop that drives both playheads.
//
// Inbound (main.ts -> widget): plain imports of the returned methods. The source-lane click/drag
// handlers (widgets/source-lane.ts) call focusSrc/srcStartAt/unfocusSrc/followTopFromSrc; the
// edits path calls dropAudioWindows; the fold nav (widgets/fold.ts) calls startAt/unfocusSrc; the
// #fold/#src dblclick handlers call audition (also passed through to widgets/preview-ab.ts as a dep
// — a widget never imports another widget, so main.ts wires transport.audition into createPreviewAB);
// the source-lane drawSrc calls updateStatus. Two narrowly-named helpers (resetSrcPanel, pauseComp)
// wrap the exact inline media-touching statements loadSegs' apply() (via resetSrcPanel) and the
// project picker's pauseComp call site used to run against the `media` holder, now that it lives here.
//
// Outbound (widget -> the rest of the client), via the typed `deps` object — the fold geometry compToX/clampScroll, the fold nav
// ensureVisible/jumpTo, and `draw` (the DIRECT fold repaint). All are fold-owned and forwarded by
// main.ts, since a widget never imports another widget. (fmt, the m:ss.dd formatter, is imported
// straight from the leaf ../util.js.) draw is a DEP, not a Ctx handle: tick() and followTopFromSrc call draw() DIRECTLY
// every frame, and the rAF-coalesced fold.scheduleDraw would change the paint cadence, so the direct
// fn rides in via deps to stay behavior-identical. drawSrc DOES come via the sanctioned Ctx handle
// (captured at mount) — the one handle Ctx now carries.
//
// Commands (the registry/keyboard surface — today's callers are all main.ts-resident so plain
// exports suffice, but the ids are registered for the dispatch table): play.toggle (Space; the
// srcFocus branch stays inside — focused source lane owns the toggle, else the comp transport),
// focus.source (focusSrc) / focus.comp (unfocusSrc; the Escape keydown execs focus.comp), goto
// (doGoto). This sets the commands-not-imports precedent for cross-widget traffic INTO
// the transport. The #speed <select> onchange wires setRate directly (its parseFloat path), the same
// way #play wires togglePlay — no rate command (an exec("rate.set") surface never materialized).
//
// This module joins the STRICT tsconfig program (client/tsconfig.check.json). The bodies below are
// the verbatim main.ts functions; only minimal honest annotations were added to satisfy strict
// (number-typed params, the media holder's existing HTMLAudioElement|null shape, `!` non-null
// narrowings on the media handles + the CompT|null/SeqT|null window bounds that the sole
// callers already guarantee via the playing-state guards, and explicit types on `let best`/`let v`).
// No logic was restructured.

import { store } from "../store.js";
import { asComp, asSeq } from "../time.js";
import { type Widget, type Ctx, type AudArmArg } from "../registry.js";
import { fmt, srcToCompAt } from "../util.js";
import { widenPoint, widenSpan, atBound, playFrom } from "../aud-policy.js";
import { realityWindow, mapWindowToRaw, type RealitySeg, type RealityWindow } from "../reality-schedule.js";
import { pageWindowSlices, ensurePages } from "../reality-buffers.js";
import { renderScheduleWav } from "../reality-render.js";
import { buildPreviewSchedule } from "../preview-schedule.js";
import { PreviewPlayer, PreviewBufferCache, PLAY_LEAD_IN } from "../preview-player.js";
import { A } from "../dom.js";
import { readTime } from "../../lib/utils.js";
import { apiBlob, apiUrl } from "../api.js";

export interface TransportDeps {
  /** DIRECT fold repaint (main.ts draw). NOT scheduleDraw — tick/followTopFromSrc paint every
   *  frame and the rAF-coalesced scheduler would change the cadence; the direct fn keeps it identical. */
  draw: () => void;
  /** comp-time -> content px (widgets/fold.ts geometry, via a main.ts forwarder) */
  compToX: (t: number) => number;
  /** clamp V.scrollX + sync the scrollbar (widgets/fold.ts geometry, via a main.ts forwarder) */
  clampScroll: () => void;
  /** scroll only if the target is off-screen (widgets/fold.ts nav, via a main.ts forwarder) */
  ensureVisible: (t: number) => void;
  /** navigation jump: select + center on comp-time t (widgets/fold.ts nav, via a main.ts forwarder) */
  jumpTo: (t: number) => void;
}

export interface TransportWidget {
  widget: Widget;
  /** drop BOTH cached audio windows (comp + source) — the edits path calls this pre/post edit */
  dropAudioWindows: () => { wasPlaying: boolean; resumeAt: number };
  /** source-panel status readout — the source lane's drawSrc opens with this */
  updateStatus: () => void;
  /** seek + play the comp transport at comp-time c (fold nav + autoRefresh resume) */
  startAt: (c: number) => void;
  /** fire-and-forget /audition of [s0,s1] on ref (dblclick handlers + passed to preview-ab) */
  audition: (s0: number, s1: number, ref?: string | null, track?: number) => void;
  /** solo / unsolo one source lane in the source panel (its button on the lane) */
  toggleSolo: (lane: number) => void;
  /** take source-panel focus at source-time t (source-lane click/wheel) */
  focusSrc: (t: number | null) => void;
  /** relock the source panel to the comp transport (fold nav + #fold click) */
  unfocusSrc: () => void;
  /** seek + play the source transport at source-time t (source-lane scrub) */
  srcStartAt: (t: number) => void;
  /** top lane follows a source click to the mapped comp point (source-lane click) */
  followTopFromSrc: (t: number) => void;
  /** reset the source panel's play/focus/window state — the exact inline block loadSegs' apply() ran */
  resetSrcPanel: () => void;
  /** pause the comp transport — the exact inline block the project picker ran */
  pauseComp: () => void;
  /** reality-playback observability for the __fst test hook: which path the comp
   *  transport is on and whether a client schedule is live */
  realityState: () => { active: boolean; lastPath: "client" | "element" | null };
}

export function createTransport(deps: TransportDeps): TransportWidget {
  const { draw, compToX, clampScroll, ensureVisible, jumpTo } = deps;
  const PB = store.state.playback;
  const V = store.state.view;
  const SY = store.state.sync;
  const PR = store.state.problems;
  const IX = store.state.interaction;

  // drawSrc arrives via the sanctioned Ctx handle at mount (a widget never imports another widget).
  // Captured here so the bodies below can call drawSrc() unchanged.
  let drawSrc: () => void = () => {};

  // The HTMLAudioElement + object-URL handles for BOTH transports stay OUT of the store (DOM /
  // resource handles, not JSON-ish state) in this module-level const holder (mutable fields).
  const media: { audio: HTMLAudioElement | null; audioURL: string | null; srcAudio: HTMLAudioElement | null; srcURL: string | null } =
    { audio: null, audioURL: null, srcAudio: null, srcURL: null };
  const WIN = 60;
  const SRCWIN = 60;

  // ── field diagnostics: window.__audLog, a ring buffer of every transport event with its
  // args (last 80). When a play gesture misbehaves in a real session, read this in the
  // console instead of reconstructing the sequence by guess. Cheap: plain pushes, no DOM.
  const win = window as unknown as { __audLog?: unknown[]; AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  const audLog: { t: number; ev: string; a?: unknown }[] = (win.__audLog = []);
  function alog(ev: string, a?: unknown){ audLog.push({t:Math.round(performance.now()), ev, a}); if(audLog.length>80) audLog.shift(); }

  // Load generation for the COMP window: bumped by every startAt and every dropAudioWindows.
  // loadAudioWindow's metadata callback (`go`, and the tick's paging continuation) checks it —
  // a STALE callback resolving after the windows were dropped (edit confirm) or after a newer
  // seek must not seek/play a dead blob and resurrect PB.playing=true. Client reality
  // schedules die by the SAME generation: tryClientWindow's page-ensure continuation checks
  // it before playing.
  let winGen = 0;

  // ── client reality playback (Handoff C: raw immutable pages) ──
  // The comp transport's PRIMARY audio path: derive the play schedule from the LOCAL doc
  // (the same V.segs the fold paints), map it through each lane's scene (seq→raw,
  // mapWindowToRaw over V.refScenes) and mix per-lane RAW /audition pages through Web
  // Audio. Pages are FILE audio — immutable under EVERY edit (comp cut/trim AND track
  // redact/restore/spread: all pure schedule math now), so post-edit audio is correct
  // instantly with no invalidation, no rev keys, no confirm-gap guard. /audio remains
  // the ROUTED FALLBACK — ineligible windows (speed≠1, multi-ref, missing scenes),
  // rate≠1 (an element time-stretch preserves pitch; Web Audio playbackRate doesn't),
  // decode/fetch failure — and awaitServerTruth keeps guarding exactly that path.
  // ONE head clock: while a client schedule is live, tick derives PB.headC from
  // ctx.currentTime (see rp.active below); every other behavior reads PB.headC exactly
  // as before.
  const rp: {
    ctx: AudioContext | null;
    player: PreviewPlayer | null;
    cache: PreviewBufferCache | null;
    /** the live schedule's clock anchor — THE head clock while set */
    active: { startHeadC: number; startCtx: number; dur: number } | null;
    lastPath: "client" | "element" | null;
  } = { ctx: null, player: null, cache: null, active: null, lastPath: null };
  function rpEnsure(): AudioContext | null {
    if (!rp.ctx) {
      const AC = win.AudioContext || win.webkitAudioContext;
      if (!AC) return null;
      rp.ctx = new AC();
      rp.player = new PreviewPlayer(rp.ctx);
      // Cap 8 pages (~45MB decoded at 44.1k × 2 lanes), not the plan's 4: a 60s comp
      // window over cut-heavy material spans >120s of SOURCE (skips excluded from comp
      // time), i.e. up to ~5-6 pages PER WINDOW — at cap 4 the LRU evicts the current
      // window's own pages and every replay refetches. Correctness never depended on
      // the cap (returned AudioBuffers stay valid after eviction); this is hit-rate.
      rp.cache = new PreviewBufferCache(rp.ctx, 8);
    }
    if (rp.ctx.state === "suspended" && rp.ctx.resume) void rp.ctx.resume(); // best effort: resume only fails on a closed context
    return rp.ctx;
  }
  /** Stop the client schedule (if any) and drop its clock anchor. Called wherever the
   *  comp transport pauses — the pause/bound/drop sites below. */
  function rpStop(): void {
    if (rp.player) rp.player.stop();
    rp.active = null;
  }
  /**
   * Try to play [c, c+WIN] through the client mixer. Resolves true when the client path
   * took the window (or the attempt went stale — nothing further to do either way),
   * false when the caller must route to the /audio element path. Reads LOCAL truth
   * (V.segs) — inside an optimistic confirm gap this is the freshly-applied doc, which
   * is exactly the point: no defer on this path.
   */
  /** Local truth end-to-end: comp walk (realityWindow) then the per-lane seq→raw hop
   *  (mapWindowToRaw) — inside a confirm gap V.segs/V.refScenes are the freshly-applied
   *  doc, and the RAW pages the schedule reads are immutable, so the gap needs no guard:
   *  an edit is audible the instant it applies locally. Pure and synchronous — also the
   *  startAt probe for whether the element path can render locally (defer bypass). */
  function deriveWindow(c: number): { rw: RealityWindow; c1: number } {
    const c1 = Math.min(V.total, c + WIN);
    return { rw: mapWindowToRaw(realityWindow(V.segs as unknown as RealitySeg[], V.refTracks, c, c1), V.refScenes), c1 };
  }
  function tryClientWindow(c: number, gen: number): Promise<boolean> {
    if (PB.rate !== 1) return Promise.resolve(false); // element path time-stretches without pitch shift (C-rate-A: fed by a LOCAL render)
    const { rw, c1 } = deriveWindow(c);
    if (!rw.eligible) {
      alog("rp.route", { reason: rw.reason });
      return Promise.resolve(false);
    }
    if (!rpEnsure()) return Promise.resolve(false);
    const ref = rw.fetchSpans.length > 0 ? rw.fetchSpans[0].ref : null;
    const paged = ref ? pageWindowSlices(ref, rw.windowSlices) : { windowSlices: [], pages: [] as number[] };
    const bufsP = ref ? ensurePages(rp.cache!, ref, paged.pages, rw.trackCount) : Promise.resolve(new Map<string, AudioBuffer>());
    return bufsP.then(
      (bufs) => {
        if (gen !== winGen) {
          alog("rp.stale", { gen });
          return true; // superseded — the newer start owns the transport
        }
        const schedule = buildPreviewSchedule({ windowSlices: paged.windowSlices, windowDur: rw.windowDur, trackCount: rw.trackCount });
        if (media.audio) media.audio.pause(); // one comp voice — the element hands over
        if (media.audioURL) { URL.revokeObjectURL(media.audioURL); media.audioURL = null; } // the element's window is not this one
        rp.player!.play(schedule, bufs);
        rp.active = { startHeadC: c, startCtx: rp.ctx!.currentTime + PLAY_LEAD_IN, dur: schedule.duration };
        rp.lastPath = "client";
        SY.audioStale = false; // the schedule just derived from the current head
        PB.winC0 = asComp(c);
        PB.winC1 = asComp(c1);
        PB.loadingNext = false;
        PB.playing = true;
        setPlayBtn();
        alog("rp.play", { c0: Math.round(c * 100) / 100, c1: Math.round(c1 * 100) / 100, nodes: schedule.nodes.length });
        return true;
      },
      () => {
        alog("rp.decodeFail");
        return false; // per-window fallback: the /audio path takes it
      },
    );
  }

  // playback speed (PB.rate) applied to both transports. A live client schedule can't
  // retune (Web Audio playbackRate pitch-shifts), so rate≠1 mid-play hands the window
  // to the element path via a restart from the current head; rate 1 keeps whatever
  // path is live until the next start.
  // An element's load() resets playbackRate to defaultPlaybackRate, so every new window
  // (the tick pages one in each WIN seconds) dropped back to 1x while #speed still read 2x.
  // Set both, on every element, at every load and play.
  /** Stop the comp transport. Ends any window load behind it too, or the next page of a 60 s
   *  window lands after the pause and starts playing. */
  function stopComp(){ winGen++; media.audio&&media.audio.pause(); rpStop(); PB.playing=false; }
  /** The same for the source transport. */
  let srcGen=0;
  function stopSrc(){ srcGen++; media.srcAudio&&media.srcAudio.pause(); PB.srcPlaying=false; }
  /** Point an element at a fetched window; settles when it can seek. */
  function takeWindow(el: HTMLAudioElement, url: string): Promise<void> { el.src=url; applyRate(el);
    return new Promise((res,rej)=>{ el.onloadedmetadata=()=>res(); el.onerror=()=>rej(new Error("the browser could not read the audio")); el.load(); }); }
  function applyRate(el: HTMLAudioElement | null | undefined){ if(el){ el.defaultPlaybackRate=PB.rate; el.playbackRate=PB.rate; } }
  function setRate(r: number){ PB.rate=r; applyRate(media.audio); applyRate(media.srcAudio);
    if(PB.playing&&rp.active&&r!==1){ alog("rp.rateHandoff",{r}); rpStop(); PB.playing=false; startAt(PB.headC); } }

  // source context — N stacked per-track waveforms (one per source mic), in speaker colours
  function updateStatus(){ const el=A("#status"); if(!el)return; const s=V.segs[V.sel];
    if(!s){ el.textContent="no selection · click a clip"; return; }
    if(s.sourceStart!==undefined){ const q=s.text?(" · “"+s.text.slice(0,50)+(s.text.length>50?"…":"")+"”"):"";
      el.textContent="sel "+fmt(s.sourceStart)+"–"+fmt(s.sourceEnd!)+" ("+(s.sourceEnd!-s.sourceStart).toFixed(2)+"s)"+q; }
    else el.textContent=s.type; }

  // The loaded audio windows (comp playback + source-panel play) are pre-edit renders —
  // without dropping them, play after an edit reuses the stale blob and the removed audio
  // still sounds (and comp times have shifted under the edit anyway).
  function dropAudioWindows(){
    const wasPlaying=PB.playing, resumeAt=PB.headC;
    alog("dropWins",{wasPlaying,headC:Math.round(PB.headC*100)/100});
    stopComp(); if(wasPlaying) setPlayBtn();   // a live client schedule is a window too — same drop
    stopSrc();
    if(media.audioURL){ URL.revokeObjectURL(media.audioURL); media.audioURL=null; } PB.winC0=null; PB.winC1=null;
    if(media.srcURL){ URL.revokeObjectURL(media.srcURL); media.srcURL=null; } PB.srcWinS0=null; PB.srcWinS1=null;
    SY.audioStale=false;   // both windows are gone — nothing stale remains to flag
    return {wasPlaying,resumeAt};
  }

  // ── comp playback (element path) ──
  // C-rate-A: the element window is a LOCAL render whenever the schedule derives
  // (renderScheduleWav over the same raw pages the rate-1 path plays) — the element
  // keeps its native pitch-preserving time-stretch but the /audio runtime dependency
  // is gone. /audio remains ONLY as break-glass for windows with no schedule
  // (multi-ref narration comps, speed≠1 comp taus, missing scenes) + the test oracle.
  function localWindowBlob(c0: number): Promise<Blob | null> {
    const { rw } = deriveWindow(c0);
    if (!rw.eligible || !rpEnsure()) return Promise.resolve(null);
    const ref = rw.fetchSpans.length > 0 ? rw.fetchSpans[0].ref : null;
    const paged = ref ? pageWindowSlices(ref, rw.windowSlices) : { windowSlices: [], pages: [] as number[] };
    const bufsP = ref ? ensurePages(rp.cache!, ref, paged.pages, rw.trackCount) : Promise.resolve(new Map<string, AudioBuffer>());
    return bufsP
      .then((bufs) => renderScheduleWav(buildPreviewSchedule({ windowSlices: paged.windowSlices, windowDur: rw.windowDur, trackCount: rw.trackCount }), bufs))
      .catch(() => null); // decode/render failure → the /audio break-glass takes it
  }
  /** Load the element's window at c0 for the start or page `gen`. The window is replaced only once
   *  the new audio is in hand, so a refused load leaves the old one whole. False when something
   *  newer took over meanwhile; rejects when the server refused. */
  function loadAudioWindow(c0: number, gen: number): Promise<boolean> {
    SY.audioStale=false; // any fresh render derives from the current head
    c0=Math.max(0,c0); const c1=Math.min(V.total,c0+WIN);
    alog("loadWin",{c0:Math.round(c0*100)/100,c1:Math.round(c1*100)/100});
    return localWindowBlob(c0).then((local)=>{
      alog(local?"loadWin.local":"loadWin.audio");
      // The /audio break-glass defers HERE, unconditionally: startAt's probe skips its
      // outer defer when a schedule derives, so if the local render then FAILS at
      // runtime (page decode error) inside a confirm gap, this is the only thing
      // standing between us and fetching a pre-edit window — the exact stale-audio
      // class Handoff C deletes. Also covers the tick's paging path, which never had
      // an outer defer. Resolves immediately when no edit is pending.
      return local ?? awaitServerTruth().then(()=>apiBlob("/audio",{comp:V.comp,c0,c1}));
    }).then(b=>{
      if(gen!==winGen) return false;
      if(media.audioURL) URL.revokeObjectURL(media.audioURL);
      media.audioURL=URL.createObjectURL(b); PB.winC0=asComp(c0); PB.winC1=asComp(c1);
      return takeWindow(media.audio??=new Audio(),media.audioURL).then(()=>gen===winGen);
    });
  }
  function setPlayBtn(){ A("#play").innerHTML=(PB.playing?"&#10073;&#10073; pause":"&#9654; play"); A("#play").classList.toggle("on",PB.playing); }
  // An optimistic edit is applied LOCALLY at 0 ms, but /audio windows are rendered by the
  // SERVER from ITS head — inside the confirm gap (~0.7s apply on a big doc) a fetch returns
  // PRE-edit audio: the removed span still sounds and everything after the seam is offset
  // (the "first play after Remove wasn't adjusted" race). So a play that starts while
  // sync.pending is set waits for the confirm first. The confirm handler clears pending and
  // drops the stale windows in the SAME synchronous branch, so once a timer sees pending
  // null the drop has already happened — the resumed start loads a fresh post-apply window.
  // Bounded: the 12s pending watchdog clears a hung op. /audition (immutable source audio)
  // is exempt. Rare double-wait (two Spaces mid-gap) resolves via the gen guard.
  function awaitServerTruth(): Promise<void> {
    if(!SY.pending) return Promise.resolve();
    alog("deferWin");
    return new Promise(res=>{ const tick=()=>{ if(!SY.pending) res(); else setTimeout(tick,50); }; tick(); });
  }
  function startAt(c: number){ PB.headC=asComp(c); PB.loadingNext=false;
    // SY.audioStale marks BOTH cached windows (comp + source) pre-edit — drop both, not just
    // the one being refetched, or the other lane keeps playing the pre-edit render after
    // the flag clears.
    if(SY.audioStale) dropAudioWindows();
    alog("startAt",{c:Math.round(c*100)/100,winC0:PB.winC0&&Math.round(PB.winC0*100)/100,winC1:PB.winC1&&Math.round(PB.winC1*100)/100});
    // gen-guard `go`: if the windows were dropped (edit confirm) or a newer seek started
    // while this load was in flight, this continuation is STALE — playing a dead blob at a
    // garbage offset and setting PB.playing=true from the grave is exactly the resurrection
    // bug class. Bump first so any OLDER pending go dies too.
    winGen++;
    // Client path FIRST (no server wait — it plays local truth); the /audio element path
    // is the routed fallback and keeps the awaitServerTruth defer.
    const gen=++winGen;
    void tryClientWindow(PB.headC, gen).then((started)=>{
      if(started) return;
      // NO gen check before the wait: the confirm's own dropAudioWindows bump must not
      // kill this start (the original invariant). g2 below is the live guard.
      // Defer bypass (C-rate-A): when the window's schedule derives locally, the element
      // load is a LOCAL render of the freshly-applied doc — server truth is irrelevant,
      // so a rate≠1 play inside a confirm gap starts immediately. awaitServerTruth keeps
      // guarding exactly the /audio break-glass (no local schedule).
      void (deriveWindow(PB.headC).rw.eligible ? Promise.resolve() : awaitServerTruth()).then(()=>{
        const g2=++winGen;
        const go=()=>{ if(g2!==winGen){ alog("go.stale",{gen:g2}); return; }
          rpStop(); rp.lastPath="element";   // the element owns the comp voice now (usually a LOCAL render since C4)
          alog("go",{headC:Math.round(PB.headC*100)/100,winC0:PB.winC0&&Math.round(PB.winC0*100)/100});
          media.audio!.currentTime=Math.max(0,PB.headC-PB.winC0!); applyRate(media.audio); media.audio!.play().catch(()=>{}); PB.playing=true; setPlayBtn(); };
        const c2=PB.headC;   // a bound-stop/seek during the wait moves the head; start where it IS
        // media.audioURL null = the current window is a CLIENT window (or none) — the
        // element must load its own render before it can play.
        if(!media.audioURL||PB.winC0===null||c2<PB.winC0||c2>=PB.winC1!-0.05) void loadAudioWindow(c2,g2).then(go); else go();   // a failed load reaches the page's unhandledrejection line
      });
    });
  }
  // Every pause clears the stop bound: only the tick's bound-stop path may leave audition
  // state behind (stoppedAtEnd). Without this, pausing MID-pass leaves stopAtC live and the
  // #play button (always plain comp resume) re-stops at the stale audition bound.
  function togglePlay(){ if(PB.playing){ alog("pause",{headC:Math.round(PB.headC*100)/100}); stopComp(); PB.stopAtC=null; setPlayBtn(); if(SY.audioStale) dropAudioWindows(); } else { alog("resume",{headC:Math.round(PB.headC*100)/100}); startAt(PB.headC); } }

  // ── audition range (docs/audition-design.md Part 1) — bounded playback, the missing
  // primitive. ONE comp-time range (PB.audRange), armed by a lint click / gutter drag /
  // post-edit re-arm (all via exec("aud.arm")); the tick loop honors PB.stopAtC. Audio stays
  // the ordinary /audio window path — REALITY listening, no preview machinery anywhere here.
  // THE model (2026-07-18): the band IS the whole play region — park at its start, stop at
  // its end, the playhead never exists outside the band while armed. No pre/post-roll outside
  // the band, no escalating replay: Space at the end just replays it. The DECISIONS
  // (point-widening at arm, loop-vs-stop at the bound, resume-vs-replay) live pure in
  // ../aud-policy.ts — this widget only actuates them against media.audio, and Part 2's
  // preview player consumes the same policy against its own engine.
  // Arm [c0,c1] as THE audition range (one range ever — arming replaces). A point-ish span
  // (post-Remove splice, zero-width lint finding) widens to ±AUD_ROLL via widenPoint — the
  // producers' only use of rolls. Producers arm, Space plays (Space stays sacred): arming
  // PAUSES a rolling transport — the audio underway is about the OLD range/pre-edit head, and
  // without the pause an F8 mid-play would clear the stop bound and let stale playback run
  // unbounded. It also parks the head AT the band start (inside the band, where Space plays).
  // source/finding = the range's PROVENANCE (registry.AudSource) — stored, not acted on here.
  function armAud(arg: AudArmArg){
    if(PB.srcFocus) unfocusSrc();   // audition owns the COMP transport — a gutter-arm under source focus must not leave Space routed to the source lane
    if(PB.playing) pauseComp();
    const a=Math.max(0,Math.min(arg.c0,arg.c1)), b=Math.max(0,Math.min(V.total,Math.max(arg.c0,arg.c1)));
    // a gutter arm is exactly what the user dragged — never widened (a live drag passes
    // through tiny spans, and a final sliver disarms at mouseup). Point-widening is for
    // producers that arm a POINT on purpose: the post-Remove splice, a zero-width finding.
    const band=arg.source==="gutter"?[a,b] as [number,number]:arg.widen?widenSpan(a,b,V.total):widenPoint(a,b,V.total);
    alog("arm",{src:arg.source,band:[Math.round(band[0]*100)/100,Math.round(band[1]*100)/100]});
    PB.audRange=[asComp(band[0]),asComp(band[1])]; PB.stoppedAtEnd=false; PB.stopAtC=null;
    // widened? keep the producer's EXACT span as the visual core (a <50ms low-conf filler
    // tile, a zero-width splice) — the fold paints it bright inside the band so the user
    // still sees WHERE the finding is. Band === span → no core (nothing to distinguish).
    PB.audCoreC=(band[0]!==a||band[1]!==b)?[asComp(a),asComp(b)]:null;
    PB.audSource=arg.source; PB.audFinding=arg.finding??null;
    PB.headC=asComp(band[0]);
    draw(); }
  function disarmAud(){
    if(!PB.audRange&&PB.stopAtC==null&&!PB.stoppedAtEnd) return;
    alog("disarm");
    PB.audRange=null; PB.audCoreC=null; PB.stopAtC=null; PB.stoppedAtEnd=false; PB.audLoop=false;
    PB.audSource=null; PB.audFinding=null;
    draw(); }
  // Play the band from `from`: bound at the band END (the head parks there on the stop —
  // still inside the band). Bands wider than the audio window ride the tick loop's paging.
  function playBand(from: number){
    if(!PB.audRange) return;
    alog("playBand",{from:Math.round(from*100)/100,stop:Math.round(PB.audRange[1]*100)/100});
    PB.stoppedAtEnd=false;
    PB.stopAtC=PB.audRange[1];
    startAt(from); }
  // The armed-range half of Space (play.toggle): pause always wins; paused mid-band resumes
  // from the head; at the end (or a stray head) it replays from the band start
  // (aud-policy.playFrom). No escalation — replay is replay.
  function audSpace(){
    if(PB.playing){ togglePlay(); return; }
    if(!PB.audRange){ togglePlay(); return; }
    playBand(playFrom([PB.audRange[0],PB.audRange[1]],PB.headC,PB.stoppedAtEnd)); }
  // ref = which source the s0/s1 window is in (selected segment's ref by default)
  function curRef(){ return (V.sel>=0&&V.segs[V.sel])?V.segs[V.sel].sourceId:null; }
  // `track` plays ONE source lane alone (the server's /audition?track=k): what one mic heard,
  // to tell a second voice from bleed. One at a time: a new audition stops the last.
  let auditionEl: HTMLAudioElement | null = null;
  function audition(s0: number, s1: number, ref?: string | null, track?: number){ if(auditionEl) auditionEl.pause();
    const a=new Audio(apiUrl("/audition",{s0,s1,ref:(ref===undefined?curRef():ref)||undefined,track})); auditionEl=a; a.play().catch(()=>{}); }

  // ── source-panel focus (independent scrub / pan / zoom / play) ──
  function focusSrc(t: number | null){ PB.srcPxps=PB.srcFocus?PB.srcPxps:V.pxps;
    if(IX.srcW1>IX.srcW0) PB.srcCenter=asSeq((IX.srcW0+IX.srcW1)/2);          // keep whatever is on screen (source-lane bounds are seq clock)
    if(t!=null) PB.srcHead=asSeq(Math.max(0,t));
    else if(!(PB.srcHead>0)){ const s=V.segs[V.sel]; if(s&&s.sourceStart!==undefined) PB.srcHead=asSeq(s.sourceStart); }
    PB.srcFocus=true; A("#src").classList.add("focused"); drawSrc();
  }
  function unfocusSrc(){ if(!PB.srcFocus)return; stopSrc(); PB.srcFocus=false; PR.probSrcRange=null; A("#src").classList.remove("focused"); drawSrc(); }
  /** loadAudioWindow, for the source transport. */
  function loadSrcWindow(s0: number, gen: number): Promise<boolean> { s0=Math.max(0,s0); const s1=s0+SRCWIN;
    return apiBlob("/audition",{s0,s1,ref:curRef()||undefined,track:PB.soloTrack??undefined}).then(b=>{
      if(gen!==srcGen) return false;
      if(media.srcURL) URL.revokeObjectURL(media.srcURL);
      media.srcURL=URL.createObjectURL(b); PB.srcWinS0=asSeq(s0); PB.srcWinS1=asSeq(s1);
      return takeWindow(media.srcAudio??=new Audio(),media.srcURL).then(()=>gen===srcGen); });
  }
  function srcStartAt(t: number){ alog("srcStartAt",{t:Math.round(t*100)/100}); PB.srcHead=asSeq(Math.max(0,t)); PB.srcLoadingNext=false;
    pauseComp();   // one transport at a time (pause clears the stop bound)
    if(SY.audioStale) dropAudioWindows();   // pre-edit renders — refetch, don't reuse (parity with startAt)
    const gen=++srcGen;
    const go=()=>{ media.srcAudio!.currentTime=Math.max(0,PB.srcHead-PB.srcWinS0!); applyRate(media.srcAudio); media.srcAudio!.play().catch(()=>{}); PB.srcPlaying=true; };
    if(PB.srcWinS0===null||PB.srcHead<PB.srcWinS0||PB.srcHead>=PB.srcWinS1!-0.05) void loadSrcWindow(Math.max(0,PB.srcHead-2),gen).then(ok=>{ if(ok) go(); }); else go();   // a failed load reaches the page's unhandledrejection line
  }
  // Solo one source lane in the source panel (its button on the lane; click again for the mix).
  // The loaded window is the other mix, so it is dropped; playback carries on from the head.
  function toggleSolo(k: number){ PB.soloTrack=PB.soloTrack===k?null:k; PB.srcWinS0=null; PB.srcWinS1=null;
    const was=PB.srcPlaying; stopSrc(); if(was) srcStartAt(PB.srcHead);
    drawSrc(); }
  function srcTogglePlay(){ if(PB.srcPlaying){ stopSrc(); if(SY.audioStale) dropAudioWindows(); drawSrc(); } else srcStartAt(PB.srcHead); }

  // Map a SOURCE time (current ref's clock) to comp time — the shared splice rule
  // (util.srcToCompAt; the ⌘Z re-arm diff uses the same). Editing flows bottom→top
  // ("edit the source with intent of changes in the comp"), so the top playhead follows
  // every source click via this map.
  function srcToComp(t: number){ return srcToCompAt(V.segs,curRef(),t); }
  // The top lane follows a source click: playhead to the mapped comp point (kept → exact;
  // removed → the splice just before), kept in view. Selection and the source panel stay
  // put — only the top playhead moves. Mid-play the comp transport restarts there.
  function followTopFromSrc(t: number){
    const ct=srcToComp(t); if(ct==null) return;
    disarmAud();   // a source-lane click is a manual seek of the top playhead — disarm (audition-design.md)
    if(PB.playing&&!PB.srcPlaying){ startAt(Math.max(0,Math.min(V.total,ct))); return; }   // comp was the live transport — keep rolling from there
    PB.headC=asComp(Math.max(0,Math.min(V.total,ct)));
    ensureVisible(PB.headC);
    draw(); }

  // reset the source panel across a load (the exact inline block loadSegs' apply() ran against
  // the now-moved media holder — same statements, so main.ts calls this instead).
  function resetSrcPanel(){ stopSrc(); PB.srcFocus=false; PB.srcHead=asSeq(0); PB.srcWinS0=PB.srcWinS1=null; A("#src").classList.remove("focused"); }
  // pause the comp transport (the exact inline block the project picker ran against media;
  // clears the stop bound — the pause-clears-bound rule at togglePlay).
  function pauseComp(){ if(PB.playing){ stopComp(); PB.stopAtC=null; setPlayBtn(); } }

  // A time that does not parse stays put: red border, and the text selected to type over.
  function doGoto(){ const g=A("#goto"); const t=readTime(g.value); if(t===null){ g.style.borderColor="#ff6b6b"; g.select(); return; }
    g.style.borderColor=""; jumpTo(Math.min(V.total,t)); }

  // rAF loop driving BOTH transports' playheads: pages the comp window, follows the playing
  // segment into the source panel, pages the source window, and writes the #time readout.
  function tick(){
    requestAnimationFrame(tick);
    if(PB.playing&&(rp.active||media.audio)){
      // ONE head clock. Client schedule live → the head derives from the Web Audio clock
      // (scheduleStartHeadC + elapsed·rate, clamped to the schedule's end); element path →
      // winC0 + currentTime exactly as before. `pos` is the same window-relative position
      // both paths feed to the paging threshold; `endedNow` is the element's `ended` /
      // the schedule's clamped end.
      let pos: number; let endedNow: boolean;
      if(rp.active){
        const el=Math.max(0,Math.min(rp.active.dur,(rp.ctx!.currentTime-rp.active.startCtx)*PB.rate));
        PB.headC=asComp(rp.active.startHeadC+el);
        pos=rp.active.startHeadC-PB.winC0!+el;
        endedNow=el>=rp.active.dur-0.005;
      } else {
        PB.headC=asComp(PB.winC0!+media.audio!.currentTime);
        pos=media.audio!.currentTime;
        endedNow=!!media.audio!.ended;
      }
      // bounded playback: crossing the band-end bound pauses and leaves the head AT the
      // band end (no rewind — still inside the band); Space here replays (stoppedAtEnd).
      // With audLoop on, wrap to the band start and keep rolling instead (aud-policy.atBound).
      // Pause FIRST (PB.playing=false) so a window reload inside playBand can't re-trigger
      // this branch off the stale currentTime.
      if(PB.stopAtC!=null&&PB.headC>=PB.stopAtC){
        stopComp(); setPlayBtn();
        PB.headC=PB.stopAtC; PB.stopAtC=null;
        alog("boundStop",{headC:Math.round(PB.headC*100)/100,loop:PB.audLoop});
        if(atBound(PB.audLoop,!!PB.audRange)==="loop") playBand(PB.audRange![0]);
        else PB.stoppedAtEnd=true;
        draw(); drawSrc();
      }
      else{
      if(!PB.loadingNext&&pos>=(PB.winC1!-PB.winC0!)-0.25){
        if(PB.winC1!<V.total-0.05){ PB.loadingNext=true; const gen=++winGen;
          // client-first paging (same shape as startAt): the next window rides the page
          // cache; ineligible/failed windows fall to the element load exactly as before.
          // a failed page load reaches the page's unhandledrejection line
          void tryClientWindow(PB.winC1!, gen).then((started)=>{
            if(started) return;   // tryClientWindow reset loadingNext on success; stale = superseded
            if(gen!==winGen){ alog("page.stale"); PB.loadingNext=false; return; }
            void loadAudioWindow(PB.winC1!,gen).then((ok)=>{ PB.loadingNext=false; if(!ok){ alog("page.stale"); return; }
              rpStop(); rp.lastPath="element";
              media.audio!.currentTime=0; applyRate(media.audio); media.audio!.play().catch(()=>{}); },
              (e)=>{ PB.loadingNext=false; if(gen===winGen) pauseComp(); throw e; }); }); }
        else if(endedNow){ stopComp(); setPlayBtn();
          // a bound clamped to comp total can lose the race to `ended` by a float hair —
          // ending with a live bound still counts as a bounded stop (Space replays; loop wraps)
          if(PB.stopAtC!=null){ PB.stopAtC=null;
            if(atBound(PB.audLoop,!!PB.audRange)==="loop") playBand(PB.audRange![0]);
            else PB.stoppedAtEnd=true; } }
      }
      // follow current playable segment in the source panel
      let cur=-1; for(let i=0;i<V.segs.length;i++){ const s=V.segs[i]; if(s.playable&&PB.headC>=s.outStart!-1e-6&&PB.headC<s.outEnd!){cur=i;break;} }
      if(cur>=0&&cur!==V.sel) V.sel=cur;
      if(PB.follow){ const W=A("#fold").clientWidth, px=compToX(PB.headC); if(px>=0&&(px<V.scrollX+80||px>V.scrollX+W-80)){ V.scrollX=px-W/2; clampScroll(); } }
      draw(); drawSrc();   // redraw source panel every frame so its playhead tracks across both mics
      }
    }
    if(PB.srcPlaying&&media.srcAudio){
      PB.srcHead=asSeq(PB.srcWinS0!+media.srcAudio.currentTime);
      if(!PB.srcLoadingNext&&media.srcAudio.currentTime>=(PB.srcWinS1!-PB.srcWinS0!)-0.25){
        // a failed page load stops here and reaches the page's unhandledrejection line
        PB.srcLoadingNext=true; const gen=++srcGen;
        void loadSrcWindow(PB.srcWinS1!,gen).then((ok)=>{ PB.srcLoadingNext=false; if(ok){ media.srcAudio!.currentTime=0; applyRate(media.srcAudio); media.srcAudio!.play().catch(()=>{}); } },
          (e)=>{ PB.srcLoadingNext=false; if(gen===srcGen) stopSrc(); throw e; }); }
      // keep the view fixed; only re-page when the playhead reaches the edge (like the top track)
      const span=IX.srcW1-IX.srcW0; if(span>0 && (PB.srcHead<IX.srcW0+span*0.06||PB.srcHead>IX.srcW1-span*0.06)) PB.srcCenter=asSeq(PB.srcHead+span*0.42);
      drawSrc();
    }
    A("#time").innerHTML=fmt(PB.headC)+' <span class="tot">/ '+fmt(V.total)+'</span>';
  }

  const widget: Widget = {
    id: "transport",
    // Transport-owned DOM wiring lives here at mount (moved verbatim from main.ts): the play
    // button, the speed <select>, the goto field/button, and the rAF tick loop. The keyboard
    // (Space / Escape) dispatches through the commands below; these direct wirings are the
    // #play->togglePlay pattern (a control invoking its handler directly).
    mount(ctx: Ctx){
      drawSrc = ctx.drawSrc;   // capture the sanctioned source-lane repaint handle
      // DELIBERATE divergence from Space: #play ALWAYS toggles the COMP transport (togglePlay),
      // even while the source lane is focused — the button is the comp's own control. Space
      // (play.toggle, below) instead honours srcFocus and toggles the SOURCE transport when the
      // source lane is focused. Two intentionally different toggles; do not "unify" them.
      A("#play").onclick=togglePlay;
      // blur after picking: a focused <select> keeps the keyboard (arrows change the speed,
      // and Space used to be swallowed), so hand focus back to the page
      A("#speed").onchange=(e: Event & {target: HTMLSelectElement})=>{ setRate(parseFloat(e.target.value)); e.target.blur(); };
      A("#gotoBtn").onclick=doGoto;
      A("#goto").addEventListener("keydown",(e: KeyboardEvent)=>{ if(e.key==="Enter"){ e.preventDefault(); doGoto(); } });
      requestAnimationFrame(tick);
    },
    commands: [
      // Space: source lane owns the toggle when focused, else the comp transport. With an
      // armed audition range, audSpace runs the bounded gesture (pause always wins; at the
      // bound it replays at the escalated pass); with no range it falls through to togglePlay,
      // so Space behaves exactly as before. Same dispatch — no parallel keydown handler.
      { id:"play.toggle", run(){ alog("play.toggle",{srcFocus:PB.srcFocus,playing:PB.playing,armed:!!PB.audRange,headC:Math.round(PB.headC*100)/100}); if(PB.srcFocus) srcTogglePlay(); else audSpace(); } },
      // audition range (docs/audition-design.md Part 1) — the arm/disarm/loop surface.
      { id:"aud.arm", run(arg){ armAud(arg); } },
      { id:"aud.disarm", run(){ disarmAud(); } },
      { id:"aud.loopToggle", run(){ PB.audLoop=!PB.audLoop; draw(); } },
      // focus.source / focus.comp — take / relock source-panel focus (the Escape keydown execs
      // focus.comp).
      { id:"focus.source", run(arg){ focusSrc(arg==null?null:Number(arg)); } },
      { id:"focus.comp", run(){ unfocusSrc(); } },
      // goto — parse the #goto field + jump .
      { id:"goto", run(){ doGoto(); } },
    ],
  };
  function realityState(){ return { active: !!rp.active, lastPath: rp.lastPath }; }

  return { widget, dropAudioWindows, updateStatus, startAt, audition, toggleSolo, focusSrc, unfocusSrc, srcStartAt, followTopFromSrc, resetSrcPanel, pauseComp, realityState };
}
