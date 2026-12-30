// client/widgets/transport.ts — the playback transport widget.
//
// Owns the PB store slice (both transports' playhead/windows/follow/rate + source focus/pan/zoom)
// and the `media` module holder (the two HTMLAudioElement + object-URL handles that stay OUT of
// the store — DOM/resource handles, not JSON-ish state). Moves the play/pause/window-loading/
// follow/status family VERBATIM out of main.ts: setRate, loadAudioWindow/setPlayBtn/startAt/
// togglePlay (comp transport), loadSrcWindow/srcStartAt/srcTogglePlay/focusSrc/unfocusSrc
// (source transport + panel focus), curRef/audition, dropAudioWindows, srcToComp/followTopFromSrc,
// updateStatus, doGoto, and the rAF `tick()` loop that drives both playheads (what a frame of it
// changes is client/transport-tick.ts).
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
import { speakerSvg } from "../speaker-sign.js";
import { later, earlier } from "../../lib/clock-types.js";
import type { CompT, SeqT } from "../../lib/clock-types.js";
import { store } from "../store.js";
import { once } from "../page-sync.js";
import { asComp, asSeq } from "../time.js";
import { type Widget, type Ctx, type AudArmArg } from "../registry.js";
import { fmt } from "../util.js";
import { srcToCompAt } from "../../lib/fst/layout.js";
import { isSourced, segRef } from "../../lib/fst/types.js";
import { widenPoint, widenSpan, playFrom } from "../aud-policy.js";
import { nextComp, nextPlay, nextSrc, scheduleClock, sounds, type Clock, type CompEffect, type Going, type PlayEvent, type Scheduled } from "../transport-tick.js";
import { realityWindow, mapWindowToRaw, windowEnd, deadSpans, REALITY_XFADE, RENDER_SR, type RealityWindow } from "../reality-schedule.js";
import { pageWindowSlices, ensurePages, PAGE_SEC, PAGE_BYTES } from "../reality-buffers.js";
import { CAP_BYTES, openAudioStore, pageKey } from "../audio-store.js";
import { fill, once as onceEach, windowsFrom, type LanePage } from "../audio-fill.js";
import { renderSchedulePcm, renderScheduleWav, roomInWav } from "../reality-render.js";
import { roomSchedule, roomUnder, type GapSpan } from "../room-under.js";
import { buildPreviewSchedule, type PreviewSchedule } from "../preview-schedule.js";
import { PreviewPlayer, PreviewBufferCache, PLAY_LEAD_IN } from "../preview-player.js";
import { lagWatch, stutterText, type Stutter } from "../stutters.js";
import { createMusicAudio, type MusicAudio } from "../music-audio.js";
import { musicHeard, playEnd, soundsAfter } from "../music-schedule.js";
import { A } from "../dom.js";
import { readTime } from "../../lib/utils.js";
import { apiBlob, apiUrl } from "../api.js";

export interface TransportDeps {
  /** DIRECT fold repaint (main.ts draw). NOT scheduleDraw — tick/followTopFromSrc paint every
   *  frame and the rAF-coalesced scheduler would change the cadence; the direct fn keeps it identical. */
  draw: () => void;
  /** comp-time -> content px (widgets/fold.ts geometry, via a main.ts forwarder) */
  compToX: (t: CompT) => number;
  /** clamp V.scrollX + sync the scrollbar (widgets/fold.ts geometry, via a main.ts forwarder) */
  clampScroll: () => void;
  /** scroll only if the target is off-screen (widgets/fold.ts nav, via a main.ts forwarder) */
  ensureVisible: (t: CompT) => void;
  /** navigation jump: select + center on comp-time t (widgets/fold.ts nav, via a main.ts forwarder) */
  jumpTo: (t: CompT) => void;
  /** a file of music has come in: what draws it can */
  musicLoaded: () => void;
}

export interface TransportWidget {
  widget: Widget;
  /** drop BOTH cached audio windows (comp + source) — the edits path calls this pre/post edit */
  dropAudioWindows: () => () => void;
  /** source-panel status readout — the source lane's drawSrc opens with this */
  updateStatus: () => void;
  /** seek + play the comp transport at comp-time c (fold nav + the resume after a refetch) */
  startAt: (c: CompT) => void;
  /** fire-and-forget /audition of [s0,s1] on ref (dblclick handlers + passed to preview-ab) */
  audition: (s0: number, s1: number, ref?: string | null, track?: number) => void;
  /** solo / unsolo one source lane in the source panel (its button on the lane) */
  toggleSolo: (lane: number) => void;
  /** take source-panel focus at source-time t (source-lane click/wheel) */
  focusSrc: (t: SeqT | null) => void;
  /** relock the source panel to the comp transport (fold nav + #fold click) */
  unfocusSrc: () => void;
  /** seek + play the source transport at source-time t (source-lane scrub) */
  srcStartAt: (t: SeqT) => void;
  /** top lane follows a source click to the mapped comp point (source-lane click) */
  followTopFromSrc: (t: SeqT) => void;
  /** reset the source panel's play/focus/window state — the exact inline block loadSegs' apply() ran */
  resetSrcPanel: () => void;
  /** pause the comp transport — the exact inline block the project picker ran */
  pauseComp: () => void;
  /** the files the music is in, for the lane that draws them */
  music: MusicAudio;
  /** music heard, or not, at the speed there is now */
  toggleMusic: () => void;
  /** reality-playback observability for the __fst test hook: which path the comp
   *  transport is on and whether a client schedule is live */
  realityState: () => { active: boolean; lastPath: "client" | "element" | null };
}

export function createTransport(deps: TransportDeps): TransportWidget {
  const M = store.state.music;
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
  // `audio` plays the comp's window; `spare` is where the next one is made ready, and then they change places.
  const media: { audio: HTMLAudioElement | null; spare: HTMLAudioElement | null; audioURL: string | null; srcAudio: HTMLAudioElement | null; srcURL: string | null } =
    { audio: null, spare: null, audioURL: null, srcAudio: null, srcURL: null };
  const WIN = 60;
  /** From one element's end to the next one's play(): more than this is told as a break. */
  const HEARD_LATE_MS = 60;
  const SRCWIN = 60;
  /** Where the comp window from `c` ends (client/reality-schedule.ts). */
  const endOf=(c: number): number=>inTail(c)?end():windowEnd(V.segs,c,V.total,WIN);
  // ── music (client/music-audio.ts) ──
  const music=createMusicAudio({ comp:()=>V.comp, onLoad:()=>deps.musicLoaded() });
  const heard=(): boolean=>musicHeard(M.heard,PB.rate);
  /** Playback goes on past the last word while music does. */
  const end=(): CompT=>heard()?playEnd(V.total,V.beds):V.total;
  const inTail=(c: number): boolean=>c>=V.total-0.01&&end()>c+0.01;
  const bedsIn=(c0: number,c1: number)=>V.beds.filter((b)=>b.end>c0&&b.start<c1);
  /** The music of the window just set going. Off, it runs silent, so that it can be turned on in its place. */
  function layMusic(c0: number,c1: number,seams: readonly number[]){ if(!rp.mixer||!rp.active) return;
    const from=asComp(c0); music.lay(rp.mixer.ctx,V.beds,from,asComp(c1),rp.active.startCtx,(t)=>soundsAfter(t,from,seams,REALITY_XFADE)); }
  function toggleMusic(){ if(PB.rate>1) M.heard.fast=!M.heard.fast; else M.heard.slow=!M.heard.slow;
    music.hear(heard()); showMusic(); ahead=null;
    if(!rp.active&&V.beds.length) dropAudioWindows()();
    deps.draw(); }   // an element's window has the music in it, or not
  function showMusic(){ const b=A("#musicOn"), on=heard(); b.classList.toggle("on",on); b.innerHTML=speakerSvg(on)+(on?" sound on":" muted");
    b.title=(on?"the music is heard":PB.rate>1?"the music is muted above 1\u00d7":"the music is muted")+"; the speech is not changed. Click, or u, "+(on?"to mute it":"to hear it"); }

  // ── field diagnostics: window.__audLog, a ring buffer of every transport event with its
  // args (last 80). When a play gesture misbehaves in a real session, read this in the
  // console instead of reconstructing the sequence by guess. Cheap: plain pushes, no DOM.
  const win = window as unknown as { __audLog?: unknown[]; AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  const audLog: { t: number; ev: string; a?: unknown }[] = (win.__audLog = []);
  function alog(ev: string, a?: unknown){ audLog.push({t:Math.round(performance.now()), ev, a}); if(audLog.length>80) audLog.shift(); }

  // Load generation for the COMP window: bumped by every startAt and every dropAudioWindows.
  // loadAudioWindow's metadata callback (`go`, and the tick's paging continuation) checks it —
  // a STALE callback resolving after the windows were dropped (edit confirm) or after a newer
  // seek must not seek/play a dead blob and resurrect the playback. Client reality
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
  // the ROUTED FALLBACK — ineligible windows (speed≠1, missing scenes),
  // rate≠1 (an element time-stretch preserves pitch; Web Audio playbackRate doesn't),
  // decode/fetch failure — and awaitServerTruth keeps guarding exactly that path.
  // ONE head clock: while a client schedule is live, tick derives PB.headC from
  // ctx.currentTime (see rp.active below); every other behavior reads PB.headC exactly
  // as before.
  interface Mixer { ctx: AudioContext; player: PreviewPlayer; cache: PreviewBufferCache }
  const rp: {
    /** made on the first play */
    mixer: Mixer | null;
    /** the live schedule's clock anchor — THE head clock while set */
    active: Scheduled | null;
    lastPath: "client" | "element" | null;
  } = { mixer: null, active: null, lastPath: null };
  /** The recordings' pages kept in the browser: opened on the first play, and filled from then on. */
  const audioKey=(ref: string, lane: number, page: number)=>pageKey(V.refAssets[ref]?.[lane],page);
  const openKept=()=>{ const s=openAudioStore();
    return { ...s, key:(ref: string, lane: number, s0: number)=>audioKey(ref,lane,Math.floor(s0/PAGE_SEC)) }; };
  type Kept=ReturnType<typeof openKept>;
  let wantedOf: { segs: unknown; scenes: unknown; win: number; pages: LanePage[] } | null = null;
  /** Every page the composition plays, the soonest needed first. */
  function wanted(): LanePage[] {
    const win=Math.floor(PB.headC/WIN);
    if(wantedOf&&wantedOf.segs===V.segs&&wantedOf.scenes===V.refScenes&&wantedOf.win===win) return wantedOf.pages;
    const pages=windowsFrom(PB.headC,V.total,endOf).flatMap((c)=>{ const { rw }=deriveWindow(c), ref=rw.eligible?rw.fetchSpans[0]?.ref:undefined;
      if(!ref) return [];
      return pageWindowSlices(ref,rw.windowSlices).pages.flatMap((page)=>Array.from({length:rw.trackCount},(_,lane)=>({ref,lane,page,key:audioKey(ref,lane,page)}))); })
      .filter((p): p is LanePage=>p.key!==null);
    wantedOf={ segs:V.segs, scenes:V.refScenes, win, pages:onceEach(pages) };
    return wantedOf.pages; }
  function showKept(done: number, of: number){ let el=A("#kept");
    if(!el){ el=document.createElement("span"); el.id="kept"; el.style.cssText="color:var(--mut);font-size:12px;font-variant-numeric:tabular-nums"; A("#time").after(el);
      el.title="How much of this composition's audio is saved in this browser. What is saved plays with no connection, and stays for the next visit. It fills in the background after the first play. Edits still need a connection."; }
    el.textContent=of?"\u2913 "+Math.floor(100*done/of)+"%":""; }
  // Breaks in playback: a count beside the time, shown only when there is one; the list is on hover.
  const stutters: Stutter[] = [];
  function stutter(why: Stutter["why"], ms: number){ stutters.push({at:PB.headC,why,ms}); alog("stutter",{why,ms:Math.round(ms),at:Math.round(PB.headC*100)/100});
    let el=A("#stutters");
    if(!el){ el=document.createElement("span"); el.id="stutters"; el.style.cssText="color:#e0a030;font-size:12px;margin-left:6px"; (A("#kept")||A("#time")).after(el); }
    el.textContent="\u26a0 "+stutters.length; el.title=stutterText(stutters); }
  let lag: ReturnType<typeof lagWatch> | null = null;
  function watchLag(ctx: AudioContext | undefined){
    if(!ctx||!rp.active||ctx.state!=="running"||ctx.currentTime<rp.active.startCtx&&!rp.active.behind){ lag=null; return; }
    lag??=lagWatch();
    const ms=lag(performance.now(),ctx.currentTime*1000); if(ms) stutter("behind",ms); }
  function fillFrom(cache: PreviewBufferCache, s: Kept): Promise<void> {
    return fill({ wanted, holds:(k)=>s.holds(k), busy:()=>(PB.going!==null&&!PB.going.sounding)||PB.loadingNext, show:showKept,
      fetch:(p)=>cache.bytes(p.ref,p.lane,p.page*PAGE_SEC,(p.page+1)*PAGE_SEC,true).then(()=>s.settled()),
      wait:(ms)=>new Promise((r)=>{ setTimeout(r,ms); }), room:Math.floor(CAP_BYTES/PAGE_BYTES) }); }
  function rpEnsure(): Mixer | null {
    if (!rp.mixer) {
      const AC = win.AudioContext || win.webkitAudioContext;
      if (!AC) return null;
      const ctx = new AC();
      // Cap 16 pages (~170MB decoded at 44.1k × 2 lanes): a 60s comp window over cut-heavy
      // material spans >120s of SOURCE (skips excluded from comp time), i.e. up to ~5-7 pages
      // PER WINDOW, and the next window's are fetched while this one plays (fetchAhead) — at
      // a smaller cap they evict the current window's own pages and every replay refetches. Correctness never depended on
      // the cap (returned AudioBuffers stay valid after eviction); this is hit-rate.
      const kept = openKept(), cache = new PreviewBufferCache(ctx, 16, undefined, kept);
      rp.mixer = { ctx, player: new PreviewPlayer(ctx), cache };
      kept.ready.then(() => fillFrom(cache, kept)).catch((e: unknown) => alog("fill.end", String(e)));   // playback does not need it
    }
    const { ctx } = rp.mixer;
    if (ctx.state === "suspended" && ctx.resume) void ctx.resume(); // best effort: resume only fails on a closed context
    return rp.mixer;
  }
  /** How often the client schedules were stopped: what was worked out before a stop is not played after it. */
  let stops = 0;
  /** Put the room under the dead stretches of a client window that plays from context time `at`. The window has started:
   *  this takes 0.1 s or so, and a pause that has begun by then gets the rest of its room. */
  async function layRoomUnder(mixer: Mixer, schedule: PreviewSchedule, bufs: Map<string, AudioBuffer>, gaps: GapSpan[], at: number): Promise<void> {
    if (gaps.length === 0) return;
    const was = stops, pieces = roomUnder(await renderSchedulePcm(schedule, bufs), gaps, RENDER_SR);
    if (stops !== was) return;
    const { ctx } = mixer, room = roomSchedule(pieces, RENDER_SR, ctx.currentTime + PLAY_LEAD_IN - at);
    mixer.player.follow(room, new Map(pieces.map((p, i) => {
      const buf = ctx.createBuffer(1, p.samples.length, RENDER_SR);
      buf.copyToChannel(p.samples, 0);
      return [room.keys[i], buf];
    })), at);
    alog("rp.room", { gaps: gaps.length, filled: pieces.length });
  }
  /** Stop the client schedule (if any) and drop its clock anchor. Called wherever the
   *  comp transport pauses — the pause/bound/drop sites below. */
  function rpStop(): void {
    stops++;
    rp.mixer?.player.stop();
    music.stop();
    rp.active = null;
  }
  /**
   * Try to play the window from c through the client mixer. Resolves true when the client path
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
    const c1 = endOf(c);
    if (inTail(c)) return { rw: { windowSlices: [], windowDur: c1 - c, trackCount: 0, fetchSpans: [], seamTimes: [], eligible: true }, c1 };   // nobody speaks any more
    return { rw: mapWindowToRaw(realityWindow(V.segs, V.refTracks, c, c1), V.refScenes), c1 };
  }
  /** Fetch the audio of the window after this one while this one plays, so a slow line does not stop
   *  playback at the join. Best effort: a page that fails is asked for again when its window starts. */
  function fetchAhead(c: number): void {
    if (c >= V.total - 0.05 || !rp.mixer) return;
    void music.ready(bedsIn(c, endOf(c)));
    const { rw } = deriveWindow(c);
    const ref = rw.eligible ? rw.fetchSpans[0]?.ref : undefined;
    if (!ref) { if (!rw.eligible) renderAhead(c); return; }
    ensurePages(rp.mixer.cache, ref, pageWindowSlices(ref, rw.windowSlices).pages, rw.trackCount)
      .then(() => alog("rp.ahead", { c0: Math.round(c * 100) / 100 }), () => alog("rp.aheadFail"));
  }
  /** Settles when the comp window that sounds has run out, or was stopped: the next never starts over it. */
  function ranOut(): Promise<void> {
    if (rp.active && rp.mixer) { const ms = (rp.active.startCtx + rp.active.dur - rp.mixer.ctx.currentTime) * 1000; return new Promise((r) => { setTimeout(r, Math.max(0, ms)); }); }
    return elementRanOut(media.audio);
  }
  function elementRanOut(el: HTMLAudioElement | null): Promise<void> {
    if (!el || el.paused || el.ended) return Promise.resolve();
    return new Promise((r) => { for (const ev of ["ended", "pause", "emptied"]) el.addEventListener(ev, () => r(), { once: true }); });
  }
  function tryClientWindow(c: number, gen: number): Promise<boolean> {
    if (PB.rate !== 1) return Promise.resolve(false); // element path time-stretches without pitch shift (C-rate-A: fed by a LOCAL render)
    const { rw, c1 } = deriveWindow(c);
    if (!rw.eligible) {
      alog("rp.route", { reason: rw.reason });
      return Promise.resolve(false);
    }
    const mixer = rpEnsure();
    if (!mixer) return Promise.resolve(false);
    const ref = rw.fetchSpans.length > 0 ? rw.fetchSpans[0].ref : null;
    const paged = ref ? pageWindowSlices(ref, rw.windowSlices) : { windowSlices: [], pages: [] as number[] };
    const bufsP = ref ? ensurePages(mixer.cache, ref, paged.pages, rw.trackCount) : Promise.resolve(new Map<string, AudioBuffer>());
    return bufsP.then(
      async (bufs) => {
        if (heard()) await music.ready(bedsIn(c, c1));
        if (!rp.active) await elementRanOut(media.audio);
        if (gen !== winGen) {
          alog("rp.stale", { gen });
          return true; // superseded — the newer start owns the transport
        }
        const schedule = buildPreviewSchedule({ windowSlices: paged.windowSlices, windowDur: rw.windowDur, trackCount: rw.trackCount });
        if (media.audio) media.audio.pause(); // one comp voice — the element hands over
        if (media.audioURL) { URL.revokeObjectURL(media.audioURL); media.audioURL = null; } // the element's window is not this one
        const now = mixer.ctx.currentTime, end = rp.active ? rp.active.startCtx + rp.active.dur : null;
        if (end !== null && end > now) {
          mixer.player.follow(schedule, bufs, end);
          rp.active = { startHeadC: c, startCtx: end, dur: schedule.duration, behind: true };
        } else {
          if (end !== null) stutter("late", (now - end) * 1000);
          const startCtx = mixer.player.play(schedule, bufs);
          rp.active = { startHeadC: c, startCtx, dur: schedule.duration, behind: false };
        }
        layMusic(c, c1, rw.seamTimes);
        rp.lastPath = "client";
        SY.audioStale = false; // the schedule just derived from the current head
        PB.winC0 = asComp(c);
        PB.winC1 = asComp(c1);
        PB.loadingNext = false;
        play("comp", "sound");
        alog("rp.play", { c0: Math.round(c * 100) / 100, c1: Math.round(c1 * 100) / 100, nodes: schedule.nodes.length });
        layRoomUnder(mixer, schedule, bufs, inTail(c) ? [] : deadSpans(rw), rp.active.startCtx).catch((e: unknown) => alog("rp.roomFail", String(e)));   // the pause stays silent
        fetchAhead(c1);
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
  /** Every change of what is on goes through here (client/transport-tick.ts nextPlay). */
  function play(on: Going["on"], ev: PlayEvent){ PB.going=nextPlay(PB.going,on,ev); setPlayBtn(); }
  /** Stop the comp transport. Ends any window load behind it too, or the next page of a 60 s
   *  window lands after the pause and starts playing. */
  function stopComp(){ winGen++; media.audio&&media.audio.pause(); rpStop(); play("comp","stop"); }
  /** The same for the source transport. */
  let srcGen=0;
  function stopSrc(){ srcGen++; media.srcAudio&&media.srcAudio.pause(); play("src","stop"); }
  /** Point an element at a fetched window; settles when it can seek. */
  function takeWindow(el: HTMLAudioElement, url: string): Promise<void> { el.src=url; applyRate(el);
    return new Promise((res,rej)=>{ el.onloadedmetadata=()=>res(); el.onerror=()=>rej(new Error("the browser could not read the audio")); el.load(); }); }
  function applyRate(el: HTMLAudioElement | null | undefined){ if(el){ el.defaultPlaybackRate=PB.rate; el.playbackRate=PB.rate; } }
  function setRate(r: number){ const was=heard(); PB.rate=r; music.hear(heard()); showMusic(); if(was!==heard()) deps.draw(); applyRate(media.audio); applyRate(media.srcAudio);
    if(PB.going?.on==="comp"&&(!PB.going.sounding||rp.active&&r!==1||!rp.active&&V.beds.length>0&&was!==heard())){ alog("rp.rateHandoff",{r}); startAt(PB.headC); } }

  // source context — N stacked per-track waveforms (one per source mic), in speaker colours
  function updateStatus(){ const el=A("#status"); if(!el)return; const s=V.segs[V.sel];
    if(!s){ el.textContent="no selection · click a clip"; return; }
    if(isSourced(s)){ const q=s.type==="kept"&&s.text?(" · “"+s.text.slice(0,50)+(s.text.length>50?"…":"")+"”"):"";
      el.textContent="sel "+fmt(s.sourceStart)+"–"+fmt(s.sourceEnd)+" ("+(s.sourceEnd-s.sourceStart).toFixed(2)+"s)"+q; }
    else el.textContent=s.type; }

  // The loaded audio windows (comp playback + source-panel play) are pre-edit renders —
  // without dropping them, play after an edit reuses the stale blob and the removed audio
  // still sounds (and comp times have shifted under the edit anyway). Whatever was on stops with
  // them; call what comes back to carry it on from its head, unless something else was started since.
  function dropAudioWindows(){
    const was=PB.going, headC=PB.headC, srcHead=PB.srcHead;
    alog("dropWins",{was,headC:Math.round(headC*100)/100});
    stopComp();   // a live client schedule is a window too — same drop
    stopSrc();
    if(media.audioURL){ URL.revokeObjectURL(media.audioURL); media.audioURL=null; } PB.winC0=null; PB.winC1=null;
    if(media.srcURL){ URL.revokeObjectURL(media.srcURL); media.srcURL=null; } PB.srcWinS0=null; PB.srcWinS1=null;
    SY.audioStale=false;   // both windows are gone — nothing stale remains to flag
    return ()=>{ if(!was||PB.going) return; if(was.on==="comp") startAt(earlier(V.total,headC)); else srcStartAt(srcHead); };
  }

  // ── comp playback (element path) ──
  // C-rate-A: the element window is a LOCAL render whenever the schedule derives
  // (renderScheduleWav over the same raw pages the rate-1 path plays) — the element
  // keeps its native pitch-preserving time-stretch but the /audio runtime dependency
  // is gone. /audio remains ONLY as break-glass for windows with no schedule
  // (speed≠1 comp taus, missing scenes) + the test oracle.
  // Rendering a window takes a while on a busy machine, so the next is rendered as soon as this one plays. It is
  // good for the document it was rendered from, and no other.
  let ahead: { c0: number; segs: unknown; scenes: unknown; beds: unknown; blob: Promise<Blob | null> } | null = null;
  function renderAhead(c0: number): void {
    if(c0>=end()-0.05) return;
    ahead={ c0, segs:V.segs, scenes:V.refScenes, beds:V.beds, blob:localWindowBlob(c0).then((b)=>b??serverWindow(c0)).catch(()=>null) };
    void ahead.blob.then((b)=>alog(b?"ahead":"aheadFail",{c0:Math.round(c0*100)/100})); }
  function nextBlob(c0: number): Promise<Blob | null> {
    const had=ahead&&ahead.c0===c0&&ahead.segs===V.segs&&ahead.scenes===V.refScenes&&ahead.beds===V.beds?ahead.blob:null; ahead=null;
    return had?had.then((b)=>b??localWindowBlob(c0)):localWindowBlob(c0); }
  /** The window as the server renders it: for one that has no local schedule, like a cut from one recording to
   *  another. Waits for the server to have the edits on screen, or it would render from before them. */
  const serverWindow=(c0: number): Promise<Blob>=>awaitServerTruth().then(()=>apiBlob("/audio",{comp:V.comp,c0,c1:endOf(c0)})).then((b)=>roomInWav(b).catch(()=>b)).then((b)=>withMusic(b,c0));   // no room is no reason not to play
  /** An element plays one sound, so the music is in it. */
  const withMusic=(b: Blob,c0: number,seams: readonly number[]=[]): Promise<Blob>=>heard()&&bedsIn(c0,endOf(c0)).length?music.mixed(b,V.beds,asComp(c0),(t)=>soundsAfter(t,asComp(c0),seams,REALITY_XFADE)).catch(()=>b):Promise.resolve(b);
  function localWindowBlob(c0: number): Promise<Blob | null> {
    const { rw } = deriveWindow(c0);
    const mixer = rw.eligible ? rpEnsure() : null;
    if (!mixer) return Promise.resolve(null);
    const ref = rw.fetchSpans.length > 0 ? rw.fetchSpans[0].ref : null;
    const paged = ref ? pageWindowSlices(ref, rw.windowSlices) : { windowSlices: [], pages: [] as number[] };
    const bufsP = ref ? ensurePages(mixer.cache, ref, paged.pages, rw.trackCount) : Promise.resolve(new Map<string, AudioBuffer>());
    return bufsP
      .then((bufs) => renderScheduleWav(buildPreviewSchedule({ windowSlices: paged.windowSlices, windowDur: rw.windowDur, trackCount: rw.trackCount }), bufs, inTail(c0) ? [] : deadSpans(rw)))
      .then((b) => withMusic(b, c0, rw.seamTimes))
      .catch(() => null); // decode/render failure → the /audio break-glass takes it
  }
  /** Load the element's window at c0 for the start or page `gen`. The window is replaced only once
   *  the new audio is in hand, so a refused load leaves the old one whole. False when something
   *  newer took over meanwhile; rejects when the server refused. */
  function loadAudioWindow(c0: number, gen: number): Promise<boolean> {
    SY.audioStale=false; // any fresh render derives from the current head
    c0=Math.max(0,c0); const c1=endOf(c0);
    alog("loadWin",{c0:Math.round(c0*100)/100,c1:Math.round(c1*100)/100});
    return nextBlob(c0).then((local)=>{
      alog(local?"loadWin.local":"loadWin.audio");
      // The /audio break-glass defers HERE, unconditionally: startAt's probe skips its
      // outer defer when a schedule derives, so if the local render then FAILS at
      // runtime (page decode error) inside a confirm gap, this is the only thing
      // standing between us and fetching a pre-edit window — the exact stale-audio
      // class Handoff C deletes. Also covers the tick's paging path, which never had
      // an outer defer. Resolves immediately when no edit is pending.
      return local ?? serverWindow(c0);
    }).then(async(b)=>{
      if(gen!==winGen) return false;
      // made ready on the other element while this one plays, so that the change is only a play()
      const url=URL.createObjectURL(b), el=media.spare??=new Audio();
      await takeWindow(el,url); await ranOut();
      if(gen!==winGen){ URL.revokeObjectURL(url); return false; }
      if(media.audioURL) URL.revokeObjectURL(media.audioURL);
      media.spare=media.audio; media.audio=el; media.audioURL=url; PB.winC0=asComp(c0); PB.winC1=asComp(c1);
      return true;
    });
  }
  /** The window the comp transport has loaded, and the source panel's; null when dropped. */
  const compWin=()=>PB.winC0===null||PB.winC1===null?null:{c0:PB.winC0,c1:PB.winC1};
  const srcWin=()=>PB.srcWinS0===null||PB.srcWinS1===null?null:{s0:PB.srcWinS0,s1:PB.srcWinS1};
  /** Play an element's window from `at` seconds into it. A play the browser refuses is not an error. */
  function playElement(el: HTMLAudioElement | null, at: number){ if(!el) return;
    el.currentTime=at; applyRate(el); el.play().catch(()=>{}); }
  function setPlayBtn(){ A("#play").innerHTML=(PB.going?.on==="comp"?"&#10073;&#10073; pause":"&#9654; play"); A("#play").classList.toggle("on",PB.going?.on==="comp"); }
  // An edit is on screen at 0 ms, but /audio windows are rendered by the SERVER from ITS head: until it has
  // answered, they have the removed span in them. So a play that needs one waits for that answer, which
  // drops the old windows before anybody waiting goes on. /audition (immutable source audio) is exempt.
  // Rare double-wait (two Spaces mid-gap) resolves via the gen guard.
  function awaitServerTruth(): Promise<void> {
    if(SY.page.at==="ahead") alog("deferWin");
    return once((p)=>p.at!=="ahead");
  }
  function startAt(c: CompT){ PB.headC=c; PB.loadingNext=false;
    // SY.audioStale marks BOTH cached windows (comp + source) pre-edit — drop both, not just
    // the one being refetched, or the other lane keeps playing the pre-edit render after
    // the flag clears.
    if(SY.audioStale) dropAudioWindows();
    alog("startAt",{c:Math.round(c*100)/100,winC0:PB.winC0&&Math.round(PB.winC0*100)/100,winC1:PB.winC1&&Math.round(PB.winC1*100)/100});
    // From here it is on, and silent: whatever else sounded has stopped, and a pause ends it. Everything
    // below asks whether `gen` still stands, so a window that lands after a pause, a drop (edit confirm)
    // or a newer start plays nothing.
    stopSrc(); stopComp(); play("comp","ask");
    const gen=winGen;
    // Client path FIRST (no server wait — it plays local truth); the /audio element path
    // is the routed fallback and keeps the awaitServerTruth defer.
    void tryClientWindow(PB.headC, gen).then(async (started)=>{
      if(started) return;
      // Defer bypass (C-rate-A): when the window's schedule derives locally, the element
      // load is a LOCAL render of the freshly-applied doc — server truth is irrelevant,
      // so a rate≠1 play inside a confirm gap starts immediately. awaitServerTruth keeps
      // guarding exactly the /audio break-glass (no local schedule).
      if(!deriveWindow(PB.headC).rw.eligible) await awaitServerTruth();
      if(gen!==winGen){ alog("go.stale",{gen}); return; }
      const c=PB.headC, has=compWin();
      // media.audioURL null = the current window is a CLIENT window (or none) — the
      // element must load its own render before it can play.
      if((!media.audioURL||!has||c<has.c0||c>=has.c1-0.05) && !await loadAudioWindow(c,gen)){ alog("go.stale",{gen}); return; }
      rp.lastPath="element";   // the element owns the comp voice now (usually a LOCAL render since C4)
      alog("go",{headC:Math.round(PB.headC*100)/100,winC0:PB.winC0&&Math.round(PB.winC0*100)/100});
      playElement(media.audio,Math.max(0,PB.headC-(PB.winC0??0))); play("comp","sound");
      if(PB.winC1!==null) renderAhead(PB.winC1);
    }).catch((e)=>{ if(gen===winGen) pauseComp(); throw e; });   // a failed load reaches the page's unhandledrejection line
  }
  // Every pause clears the stop bound: only the tick's bound-stop path may leave audition
  // state behind (stoppedAtEnd). Without this, pausing MID-pass leaves stopAtC live and the
  // #play button (always plain comp resume) re-stops at the stale audition bound.
  function togglePlay(){ if(PB.going?.on==="comp"){ alog("pause",{headC:Math.round(PB.headC*100)/100}); stopComp(); PB.stopAtC=null; if(SY.audioStale) dropAudioWindows(); } else { alog("resume",{headC:Math.round(PB.headC*100)/100}); startAt(PB.headC); } }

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
    pauseComp();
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
  function playBand(from: CompT){
    if(!PB.audRange) return;
    alog("playBand",{from:Math.round(from*100)/100,stop:Math.round(PB.audRange[1]*100)/100});
    PB.stoppedAtEnd=false;
    PB.stopAtC=PB.audRange[1];
    startAt(from); }
  // The armed-range half of Space (play.toggle): pause always wins; paused mid-band resumes
  // from the head; at the end (or a stray head) it replays from the band start
  // (aud-policy.playFrom). No escalation — replay is replay.
  function audSpace(){
    if(PB.going?.on==="comp"){ togglePlay(); return; }
    if(!PB.audRange){ togglePlay(); return; }
    playBand(playFrom([PB.audRange[0],PB.audRange[1]],PB.headC,PB.stoppedAtEnd)); }
  // ref = which source the s0/s1 window is in (selected segment's ref by default)
  function curRef(){ return segRef(V.segs[V.sel]); }
  // `track` plays ONE source lane alone (the server's /audition?track=k): what one mic heard,
  // to tell a second voice from bleed. One at a time: a new audition stops the last.
  let auditionEl: HTMLAudioElement | null = null;
  function audition(s0: number, s1: number, ref?: string | null, track?: number){ if(auditionEl) auditionEl.pause();
    const a=new Audio(apiUrl("/audition",{comp:V.comp,s0,s1,ref:(ref===undefined?curRef():ref)||undefined,track})); auditionEl=a; a.play().catch(()=>{}); }

  // ── source-panel focus (independent scrub / pan / zoom / play) ──
  function focusSrc(t: SeqT | null){ PB.srcPxps=PB.srcFocus?PB.srcPxps:V.pxps;
    if(IX.srcW1>IX.srcW0) PB.srcCenter=asSeq((IX.srcW0+IX.srcW1)/2);          // keep whatever is on screen (source-lane bounds are seq clock)
    if(t!=null) PB.srcHead=later(asSeq(0),t);
    else if(!(PB.srcHead>0)){ const s=V.segs[V.sel]; if(s&&isSourced(s)) PB.srcHead=asSeq(s.sourceStart); }
    PB.srcFocus=true; A("#src").classList.add("focused"); drawSrc();
  }
  function unfocusSrc(){ if(!PB.srcFocus)return; stopSrc(); PB.srcFocus=false; PR.probSrcRange=null; A("#src").classList.remove("focused"); drawSrc(); }
  /** loadAudioWindow, for the source transport. */
  function loadSrcWindow(s0: number, gen: number): Promise<boolean> { s0=Math.max(0,s0); const s1=s0+SRCWIN;
    return apiBlob("/audition",{comp:V.comp,s0,s1,ref:curRef()||undefined,track:PB.soloTrack??undefined}).then(async(b)=>{
      await elementRanOut(media.srcAudio);
      if(gen!==srcGen) return false;
      if(media.srcURL) URL.revokeObjectURL(media.srcURL);
      media.srcURL=URL.createObjectURL(b); PB.srcWinS0=asSeq(s0); PB.srcWinS1=asSeq(s1);
      return takeWindow(media.srcAudio??=new Audio(),media.srcURL).then(()=>gen===srcGen); });
  }
  function srcStartAt(t: SeqT){ alog("srcStartAt",{t:Math.round(t*100)/100}); PB.srcHead=later(asSeq(0),t); PB.srcLoadingNext=false;
    pauseComp();   // the pause clears the stop bound
    if(SY.audioStale) dropAudioWindows();   // pre-edit renders — refetch, don't reuse (parity with startAt)
    stopSrc(); play("src","ask");
    const gen=srcGen;
    const go=()=>{ playElement(media.srcAudio,Math.max(0,PB.srcHead-(PB.srcWinS0??0))); play("src","sound"); };
    const has=srcWin();
    if(!has||PB.srcHead<has.s0||PB.srcHead>=has.s1-0.05) void loadSrcWindow(Math.max(0,PB.srcHead-2),gen).then(ok=>{ if(ok) go(); }).catch((e)=>{ if(gen===srcGen) stopSrc(); throw e; }); else go();   // a failed load reaches the page's unhandledrejection line
  }
  // Solo one source lane in the source panel (its button on the lane; click again for the mix).
  // The loaded window is the other mix, so it is dropped; playback carries on from the head.
  function toggleSolo(k: number){ PB.soloTrack=PB.soloTrack===k?null:k; PB.srcWinS0=null; PB.srcWinS1=null;
    const was=PB.going?.on==="src"; stopSrc(); if(was) srcStartAt(PB.srcHead);
    drawSrc(); }
  function srcTogglePlay(){ if(PB.going?.on==="src"){ stopSrc(); if(SY.audioStale) dropAudioWindows(); drawSrc(); } else srcStartAt(PB.srcHead); }

  // Map a SOURCE time (current ref's clock) to comp time — the shared splice rule
  // (lib/fst/layout.ts srcToCompAt; the ⌘Z re-arm diff uses the same). Editing flows bottom→top
  // ("edit the source with intent of changes in the comp"), so the top playhead follows
  // every source click via this map.
  function srcToComp(t: SeqT){ return srcToCompAt(V.segs,curRef(),t); }
  // The top lane follows a source click: playhead to the mapped comp point (kept → exact;
  // removed → the splice just before), kept in view. Selection and the source panel stay
  // put — only the top playhead moves. Mid-play the comp transport restarts there.
  function followTopFromSrc(t: SeqT){
    const ct=srcToComp(t); if(ct==null) return;
    disarmAud();   // a source-lane click is a manual seek of the top playhead — disarm (audition-design.md)
    if(PB.going?.on==="comp"){ startAt(later(asComp(0),earlier(V.total,ct))); return; }   // comp was the live transport — keep rolling from there
    PB.headC=later(asComp(0),earlier(V.total,ct));
    ensureVisible(PB.headC);
    draw(); }

  // reset the source panel across a load (the exact inline block loadSegs' apply() ran against
  // the now-moved media holder — same statements, so main.ts calls this instead).
  function resetSrcPanel(){ stopSrc(); PB.srcFocus=false; PB.srcHead=asSeq(0); PB.srcWinS0=PB.srcWinS1=null; A("#src").classList.remove("focused"); }
  // pause the comp transport (the exact inline block the project picker ran against media;
  // clears the stop bound — the pause-clears-bound rule at togglePlay).
  function pauseComp(){ if(PB.going?.on==="comp"){ stopComp(); PB.stopAtC=null; } }

  // A time that does not parse stays put: red border, and the text selected to type over.
  function doGoto(){ const g=A("#goto"); const t=readTime(g.value); if(t===null){ g.style.borderColor="#ff6b6b"; g.select(); return; }
    g.style.borderColor=""; jumpTo(earlier(V.total,asComp(t))); }

  /** The next comp window, client-first (as startAt): the page cache, then the element. A failed
   *  load stops playback and reaches the page's unhandledrejection line. */
  function pageComp(from: number){ const gen=++winGen; let ended=0;
    if(!rp.active) media.audio?.addEventListener("ended",()=>{ ended=performance.now(); },{once:true});
    void tryClientWindow(from, gen).then((started)=>{
      if(started) return;   // tryClientWindow reset loadingNext on success; stale = superseded
      if(gen!==winGen){ alog("page.stale"); PB.loadingNext=false; return; }
      void loadAudioWindow(from,gen).then((ok)=>{ PB.loadingNext=false; if(!ok){ alog("page.stale"); return; }
        rpStop(); rp.lastPath="element";
        playElement(media.audio,0);
        const ms=ended?performance.now()-ended:0; if(ms>HEARD_LATE_MS) stutter("late",ms);
        if(PB.winC1!==null) renderAhead(PB.winC1); },
        (e)=>{ void ranOut().then(()=>{ if(gen===winGen){ PB.loadingNext=false; pauseComp(); } }); throw e; }); }); }
  function pageSrc(from: number){ const gen=++srcGen;
    void loadSrcWindow(from,gen).then((ok)=>{ PB.srcLoadingNext=false; if(ok) playElement(media.srcAudio,0); },
      (e)=>{ PB.srcLoadingNext=false; if(gen===srcGen) stopSrc(); throw e; }); }

  const elementClock=(el: HTMLAudioElement,win0: number): Clock=>({head:win0+el.currentTime,pos:el.currentTime,ended:el.ended});
  function doComp(e: CompEffect){
    switch(e.kind){
      case "stop": stopComp(); return;
      case "bounded": alog("boundStop",{headC:Math.round(e.at*100)/100,loop:e.loop}); return;
      case "replay": playBand(e.from); return;
      case "page": pageComp(e.from); return;
      case "centre": V.scrollX=e.x-A("#fold").clientWidth/2; clampScroll(); return;
      case "paint": draw(); drawSrc(); } }   // the source panel too: its playhead tracks across both mics

  // rAF loop driving BOTH transports' playheads. What a frame changes is client/transport-tick.ts;
  // this reads the clocks, keeps the state and does what it asks. The state goes in first, so a
  // replay starts from it.
  // A page nobody sees gets no frames, and the sound would end with the window it is in: a timer asks then.
  function tick(){ requestAnimationFrame(tick); frame(); }
  function frame(){
    watchLag(rp.mixer?.ctx);
    const win=sounds(PB.going,"comp")?compWin():null, el=media.audio;
    const now=!win?null:rp.active&&rp.mixer?scheduleClock(rp.active,rp.mixer.ctx.currentTime,PB.rate,win.c0):el&&elementClock(el,win.c0);
    if(win&&now){
      const { headC, stopAtC, stoppedAtEnd, loadingNext, audRange, audLoop }=PB;
      const { state: { sel, ...play }, effects }=nextComp({ headC, stopAtC, stoppedAtEnd, loadingNext, audRange, audLoop, sel:V.sel, segs:V.segs, total:end(), winC0:win.c0, winC1:win.c1,
        follow:PB.follow&&!M.mode?{ width:A("#fold").clientWidth, scrollX:V.scrollX, x:compToX }:null }, now);
      Object.assign(PB,play);
      if(sel!==V.sel) V.sel=sel;
      for(const e of effects) doComp(e); }
    if(!PB.going&&!M.mode&&PB.headC>V.total) PB.headC=V.total;
    const srcOn=sounds(PB.going,"src")?srcWin():null;
    if(srcOn&&media.srcAudio){
      const { state, effects }=nextSrc(PB,elementClock(media.srcAudio,srcOn.s0),srcOn,{w0:IX.srcW0,w1:IX.srcW1});
      Object.assign(PB,state);
      for(const e of effects) pageSrc(e.from);
      drawSrc(); }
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
      const speed=A("#speed"); speed.onchange=()=>{ setRate(parseFloat(speed.value)); speed.blur(); };
      A("#musicOn").onclick=()=>{ toggleMusic(); A("#musicOn").blur(); }; showMusic();
      A("#gotoBtn").onclick=doGoto;
      A("#goto").addEventListener("keydown",(e: KeyboardEvent)=>{ if(e.key==="Enter"){ e.preventDefault(); doGoto(); } });
      requestAnimationFrame(tick);
      setInterval(()=>{ if(document.hidden) frame(); },1000);
    },
    commands: [
      // Space: source lane owns the toggle when focused, else the comp transport. With an
      // armed audition range, audSpace runs the bounded gesture (pause always wins; at the
      // bound it replays at the escalated pass); with no range it falls through to togglePlay,
      // so Space behaves exactly as before. Same dispatch — no parallel keydown handler.
      { id:"play.toggle", run(){ alog("play.toggle",{srcFocus:PB.srcFocus,going:PB.going,armed:!!PB.audRange,headC:Math.round(PB.headC*100)/100}); if(PB.srcFocus) srcTogglePlay(); else audSpace(); } },
      // audition range (docs/audition-design.md Part 1) — the arm/disarm/loop surface.
      { id:"aud.arm", run(arg){ armAud(arg); } },
      { id:"aud.disarm", run(){ disarmAud(); } },
      { id:"aud.loopToggle", run(){ PB.audLoop=!PB.audLoop; draw(); } },
      // focus.source / focus.comp — take / relock source-panel focus (the Escape keydown execs
      // focus.comp).
      { id:"focus.source", run(arg){ focusSrc(arg==null?null:asSeq(Number(arg))); } },
      { id:"focus.comp", run(){ unfocusSrc(); } },
      { id:"music.toggle", run(){ toggleMusic(); } },
      // goto — parse the #goto field + jump .
      { id:"goto", run(){ doGoto(); } },
    ],
  };
  function realityState(){ return { active: !!rp.active, lastPath: rp.lastPath }; }

  return { widget, dropAudioWindows, updateStatus, startAt, audition, toggleSolo, focusSrc, unfocusSrc, srcStartAt, followTopFromSrc, resetSrcPanel, pauseComp, music, toggleMusic, realityState };
}
