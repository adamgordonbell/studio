// client/main.ts — the FST editor's BOOT + REGISTRY module.
// What is here is glue: loadDoc/loadSegs/switchComp, the SSE sync plane, the banners, the
// sidebar/layers plumbing, the key table, widget construction and registration, the pickers, the
// frozen Playwright test hooks (__fst/__src/__previewAB/__srcFocusAt), applyHash, and boot. Each UI
// feature is a module in widgets/, edits are edits-controller.ts, and each module's header says
// what it takes and gives. It is in the strict program (client/tsconfig.check.json).
//
// Chunk 1 (migration-research/12 A2): the client now holds the whole doc and derives the
// view locally instead of fetching /segments. resolveProject + deriveView run off the
// shared lib/ engine (crypto-shimmed browser-clean); the store holds the doc plane.
import type { CompT, SeqT } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { twinGroups } from "../lib/sequence-twins.js";
import { deriveView, type DerivedView } from "./derive.js";
import { store } from "./store.js";
import { asComp, asSeq } from "./time.js";
import { clearFetchQueue, invalidate as peaksInvalidate } from "./peaks.js";
import { register, exec, type Widget, type Ctx } from "./registry.js";
// isRedact/probKey are passed into the preview's deps: a widget never imports another widget.
import { createProblems } from "./widgets/problems.js";
import { isRedact, probKey } from "../lib/fst/row-list.js";
import { createPreviewAB } from "./widgets/preview-ab.js";
import { createTransport } from "./widgets/transport.js";
import { sounds } from "./transport-tick.js";
import { createSourceLane } from "./widgets/source-lane.js";
import { createFold } from "./widgets/fold.js";
import { createMusic } from "./widgets/music.js";
import { createMusicStrip } from "./widgets/music-strip.js";
import { createMarquee } from "./widgets/marquee.js";
import { createSections } from "./widgets/sections.js";
import { createEdgePick } from "./widgets/edge-pick.js";
import { createCutMenu } from "./widgets/cut-menu.js";
import { headSpan } from "./trim-drag.js";
import { mountLaneResizers } from "./widgets/lane-resize.js";
import { createEditsController } from "./edits-controller.js";
// The composition-by-name matcher is shared with fst-serve (server) — one copy in lib/pick-comp.ts.
import { pickCompByName } from "../lib/pick-comp.js";
import { A } from "./dom.js";
import { bootMark, escapeHtml } from "./util.js";
import { labelColour, labelKey, LON } from "./layers.js";
import { readCachedDoc, writeCachedDoc, touchCachedDoc, whenIdle, docCacheStats, UNREADABLE } from "./doc-cache.js";
import { u } from "./mount.js";
import { showHint } from "./hint.js";
import { FINDING_KEYS, findingCommand, type FindingKey, type FindingState } from "./finding-keys.js";
import { changesAudio } from "./edit-effects.js";
import { dispatchKey, focusOf, rowsIn, takesArrows, takesLetters, typesText, type KeyBinding } from "./keymap.js";
import { apiGet, apiPost, apiPostQuery, apiUrl, ApiError, listen, PAGE_ID, type SseHandlers } from "./api.js";
import type { ResolvedProject, DescriptDocument, ResolvedComposition } from "../lib/types.js";
import { DAMAGE_NOTE, type BannerNote, type RouteResponse } from "../lib/fst/routes.js";
import { isSourced, type KeptSegment } from "../lib/fst/types.js";
import { answered, atRest, type Held, type Origin, type SyncEvent, type Touched } from "../lib/fst/page-sync.js";
import type { HeadRef } from "../lib/fst/routes.js";
import { musicLayers } from "../lib/fst/music-view.js";
import { gotoHash } from "../lib/fst/goto.js";
import { dispatch, once, type Page } from "./page-sync.js";
import { keepPlace, lastPlace } from "./place.js";
// GET /doc (whole doc + seq + hash, gzip auto-gunzipped), resolveProject, stash into the
// store's doc plane. `?comp=` makes the server source that comp's standalone refs (A7/R1) so
// /peaks//audio//audition work. Returns the payload (doc always filled) for callers that want
// seq/hash. The browser doc cache (client/doc-cache.ts) rides along: the cached copy's hash goes
// up as `have`, and when the server answers "that is my head" the doc comes from IndexedDB
// instead of the wire. seq/hash always come from the server, never from the cache.
/** `from`: where the bytes came from; `rewrite`: the cache vouched for bytes it could not read. */
type DocReply = RouteResponse<"/doc"> & { doc: DescriptDocument; from: "network" | "cache"; rewrite?: boolean };
function fetchDoc(): Promise<DocReply> {
  const pid=SY.page.project, cached=readCachedDoc(pid);
  const full=(rewrite?: boolean): Promise<DocReply> => apiGet("/doc", { comp: V.comp }).then((dd) => {
    if (!dd.doc) throw new Error("/doc sent no document");
    return { ...dd, doc: dd.doc, from: "network", rewrite };
  });
  return cached.hash.then((have) => {
    if (!have) { docCacheStats.source = "network"; docCacheStats.reason = "no cached copy"; return full(); }
    return apiGet("/doc", { comp: V.comp, have }).then(async (dd): Promise<DocReply> => {
      if (dd.doc) { docCacheStats.source = "network"; docCacheStats.reason = "server head moved past the cached copy"; return { ...dd, doc: dd.doc, from: "network" }; }
      const text = await cached.text();
      let doc: DescriptDocument | null = null;
      try { if (text !== null) doc = JSON.parse(text) as DescriptDocument; } catch { doc = null; }
      // The server vouched for the hash but the bytes are gone (evicted, or torn by another
      // tab's write between the two reads): ask again, plainly.
      if (!doc) { docCacheStats.source = "network"; docCacheStats.reason = UNREADABLE; return full(true); }
      docCacheStats.source = "cache"; docCacheStats.reason = undefined;
      void touchCachedDoc(dd.projectId ?? pid);
      return { ...dd, doc, from: "cache" };
    });
  });
}
/** The server's document, resolved for the composition on screen. Whether it is shown is the sync state's to say. */
function loadDoc(): Promise<{ project: string; held: Held<ResolvedProject> }> {
  const pid=SY.page.project;
  bootMark("doc-start");
  return fetchDoc()
    .then((dd) => {
      bootMark("doc-json");
      // Over sequence twins the server names the sequence this comp plays: resolve within it,
      // as the server does, so the lanes, words and local edits are that twin's alone.
      const rp = resolveProject(dd.doc, dd.scope ? { scope: dd.scope } : undefined);
      bootMark("doc-resolved");
      const project = dd.projectId ?? pid;
      if (dd.damage !== undefined && project === SY.page.project) renderWarnings(shownWarnings, [...(dd.damage ? [dd.damage] : []), ...shownNotices.filter((n) => n.id !== DAMAGE_NOTE)]);
      // over twins the banner's notices and the return gate are the open sequence's own
      if (dd.notices !== undefined && project === SY.page.project) { renderWarnings(shownWarnings, dd.notices); blockOnReturnGate(dd.returnGate ?? null); }
      // A downloaded doc goes into the cache once the tab is idle — only if it is STILL the
      // doc on screen then (no edit or refresh has replaced it), so the stored bytes always
      // match the hash they are filed under.
      if (dd.from === "network") {
        const { doc, hash } = dd, rewrite = dd.rewrite === true;
        whenIdle(() => { void writeCachedDoc(project, hash, doc,
          () => SY.page.at === "level" && SY.page.base.doc.doc === doc && SY.page.base.hash === hash, { rewrite }); });
      }
      return { project, held: { seq: dd.seq, hash: dd.hash, doc: rp } };
    });
}
/** The copy this browser has, for a page opened with no server. Over sequence twins the server says which one is
 *  played, and an edit on the wrong one would be on other people's words: there is none then. */
async function savedCopy(): Promise<Held<ResolvedProject> | null> {
  const cached=readCachedDoc(SY.page.project), hash=await cached.hash, text=hash===null?null:await cached.text();
  if(hash===null||text===null) return null;
  const doc=JSON.parse(text) as DescriptDocument;
  return twinGroups(doc).length>0 ? null : { seq:-1, hash, doc:resolveProject(doc) };
}
/** Load the page again, with every edit that waits on the disk. */
function reloadPage(){ void (edits.waits?.stored()??Promise.resolve()).then(()=>{ location.reload(); }); }
/** Have the document fetched (again) and wait until it is on the screen; false: it did not come. */
async function fetched(e: SyncEvent<ResolvedProject>): Promise<boolean> {
  dispatch(e);
  await once(atRest);
  await edits.drawn();
  return SY.page.at !== "behind";
}
// A standalone-ref comp (narration/overdub) draws its audio from a ref that is NOT one of the
// combined sequences sourced at boot. The client's local deriveView no longer triggers
// /segments' ensureCompSourced, so those refs must be sourced server-side (via /doc?comp=)
// before /peaks//blendpeaks//audition//audio can serve the ref's OWN audio (12 R1) — else
// sourcesForRef silently falls back to the main sequence (wrong waveform + audition audio).
// Combined-sequence comps are already sourced at boot, so they stay a free local re-derive (A2).
function compNeedsSourcing(rc: ResolvedComposition | null){
  const rp=store.state.doc.resolved; if(!rp||!rc) return false;
  const combined=new Set<string>(rp.sequences.map(sq=>sq.mediaRef.id));
  for(const rid of [...(rc.taus||[]).map(t=>t.audioSegment&&t.audioSegment.mediaRefId),...musicLayers(rp.doc,rc).map(l=>l.ref)]){
    if(!rid||combined.has(rid)) continue; const mr=rp.mediaRefById.get(rid);
    if(mr&&mr.assetGuid) return true; }   // a downloadable standalone ref → the server must source it
  return false;
}
// Re-render for the current `comp`: source-then-derive when it needs it (a rare narration/
// overdub comp), else a free local re-derive (the common combined-sequence path, unchanged).
function switchComp(){
  exec("aud.disarm");   // a comp switch invalidates the armed audition range (audition-design.md)
  // remember "where was I": fire-and-forget pref ping — the server persists the
  // last-viewed comp per project (.fst-session/last.json) and resumes it on boot//load
  try{ fetch(apiUrl("/last-comp",{comp:V.comp}),{method:"POST"}).catch(()=>{}); }catch(e){}
  const rp=store.state.doc.resolved, rc=rp?pickCompByName(rp.compositions,V.comp):null;
  // over sequence twins the comp may play the other twin: refetch so the server re-scopes and says which
  if(!edits.waits?.down()&&rp&&rp.doc&&(twinGroups(rp.doc).length>0||(rc&&compNeedsSourcing(rc)))) return fetched({ev:"refetch"});
  return loadSegs();
}
window.addEventListener("error",e=>{ showHint("JS error: "+(e.message||e.error)+" @"+(e.lineno||"?"),true); });
window.addEventListener("unhandledrejection",e=>{ showHint("promise: "+(e.reason&&e.reason.message||e.reason),true); });
const BOOT=window.__FST_BOOT;
const SY=store.state.sync;   // SYNC-family module globals (edit depths, audio-stale, freeze causes, refresh coalescing, peak-invalidate) live in store.state.sync; mutated in place — the imperative coordination path, no subscribers
const PB=store.state.playback;   // PLAYBACK-family module globals (comp + source transports: playhead/windows/follow/rate, source focus/pan/zoom) live in store.state.playback; mutated in place — same imperative path, no subscribers. Its time fields carry the time.ts brands (headC/winC0/winC1 = CompT; srcCenter/srcHead/srcWinS0/srcWinS1 = SeqT); DOM/resource handles (Audio elements + object URLs) stay OUT of the store in `media` below so the store stays JSON-ish.
const V=store.state.view;   // VIEW-family module globals (the rendered composition + its derived geometry: comp/threshold/zoom/scroll/totals, project + source names, the derived segs/layout/selection index, the word + ref-clip overlays, and the last-view signature) live in store.state.view; mutated in place — the imperative render path, no subscribers. V.total is branded CompT (its one write asserts via asComp; the rest are plain). DOM handles (canvas ctx, table rows) stay OUT of the store. srcNames is reassigned by the /load handler.
const PR=store.state.problems;   // PROBLEMS-family module globals (authoritative lint rows + filter/sort/cursor state: rows/ignored/sort/view/tier/typeSel/probIdx/curSel/probSrcRange/pendingCleared) live in store.state.problems; mutated in place — the imperative path, no subscribers. probSrcRange is branded [SeqT,SeqT] (asSeq at the fresh-literal write sites); the fold-lane range concept is PB.audRange (docs/audition-design.md). The DOM render artifacts (PROBNAV row->tr map, the tombstone row) stay OUT of the store as module lets. All defaults match initialState() verbatim, so no boot seeding.
const PF=store.state.prefs;   // PREFS-family module globals (display preferences: layerOn = per-(lane,kind) overlay toggles persisted as fstLayers; vocab = the /vocab label kinds; rms = waveform shape) live in store.state.prefs; mutated in place — the imperative path, no subscribers. All plain data (JSON-ish); layerOn is seeded from localStorage below, vocab from /vocab.
const IX=store.state.interaction;   // INTERACTION-family module globals (transient pointer gestures + their guards: the fold-lane trim drag, edge/marquee hovers, marquee drag, source-lane edge drag, click-swallow guards, the rAF draw-pending flag, and the source lane's on-screen window srcW0/srcW1) live in store.state.interaction; mutated in place — no subscribers. All plain + serializable (so __state() shows the live gesture). The per-frame lane cache (ux.laneInfo) and the preview-audio handles (pv.*) stay OUT of the store as module holders (the remove-arm timer moved into widgets/problems.ts). Time-ish fields (drag.previewSrc, selDrag.anchor, srcEdge.cut/pos, srcW0/srcW1) are kept plain — branded only where they enter SEL/PB/an edit.
const MM=store.state.music;
const SEL=store.state.selection;   // SELECTION-family module globals (marquee selections: foldSel = comp-clock {t0,t1}; laneSel = sequence-clock {lane,name,ref,s0,s1} — name/ref frozen at creation so a reseat can't silence the wrong track) live in store.state.selection; mutated in place — the imperative path, no subscribers. foldSel.t0/t1 are branded CompT, laneSel.s0/s1 SeqT (asComp/asSeq at the fresh-literal write sites). Defaults (null/null) match initialState(). __fst() reads SEL.foldSel/SEL.laneSel — hook shape unchanged.
const PROJECT=BOOT.project, COMPS=BOOT.comps, DEFAULT=BOOT.defaultComp, PROJECTS=BOOT.projects, PROJECTID=BOOT.projectId;
// PROJECTID is the one at boot; the picker swaps projects live, and SY.page.project is the one now.
const ALLOWWRITE=BOOT.allowWrite;
const WARNINGS=BOOT.warnings;
const NOTICES=BOOT.notices;
// VIEW slice boot init: comp/projName/srcNames seed from the boot constants; the numeric/bool
// defaults (thr=5, pxps=32, scrollX=0, totalPx=0, collapse=true) and total=asComp(0) already
// match store.ts initialState() verbatim, so only the boot-derived three are assigned here.
V.comp=DEFAULT; V.projName=PROJECT; V.srcNames=BOOT.srcNames;
// Server-merge desync alarm. Amber + ⚠ glyph (never red — colorblind-safe); the
// remedy (run track-sync lint) is in the text. Populated at initial load; the
// project-picker's /load refreshes it via renderWarnings(list). Entries are
// {id,message}; the dismiss button POSTs /ack-merges (owner has verified via
// track-sync/ears) so exactly these merges stay quiet — a NEW merge alarms anew.
// `notices` share the banner but carry NO dismiss: a truncated labeling isn't something
// the owner can verify away, it's stale data — the button would only hide a still-true
// message. The dismiss renders whenever there are merge warnings, and acks only those.
let shownWarnings: BannerWarning[] = [];
type BannerWarning = Pick<BannerNote,"message">&Partial<BannerNote>;
/** The notices of the project shown: a call that has none to give leaves them. */
let shownNotices: BannerNote[] = [];
function renderWarnings(list: BannerWarning[] | null | undefined, notes?: BannerNote[] | null){ const el=A("#mergewarn"); if(!el)return;
  const warns=list||[], notices=notes!==undefined?(notes||[]):shownNotices;
  shownWarnings=warns; shownNotices=notices;
  if(!warns.length && !notices.length){ el.classList.remove("on"); el.innerHTML=""; return; }
  const row=(w: BannerWarning)=>"<div"+(w.why?" title=\""+escapeHtml(w.why)+"\" style=\"cursor:help\"":"")+"><span class=\"wglyph\">\u26a0</span>"+escapeHtml(w.message)
    +(w.repair&&ALLOWWRITE?"<button id=\"repairgate\" style=\"margin-left:8px\">Repair</button>":"")+"</div>";
  el.innerHTML=warns.map(row).join("")+notices.map(row).join("")
    +(warns.length?"<div><button id=\"ackmerges\">\u2713 verified \u2014 dismiss</button></div>":"");
  el.classList.add("on");
  const rb=A("#repairgate"); if(rb) rb.onclick=()=>{ exec("edit.repair"); };
  const b=A("#ackmerges");
  if(b) b.onclick=()=>apiPost("/ack-merges",{projectId:SY.page.project}).then(()=>renderWarnings([],notices),(e: unknown)=>showHint("not dismissed: "+(e instanceof Error?e.message:String(e)),true));
}
renderWarnings(WARNINGS,NOTICES);
// The return gate (lib/episode/return-gate.ts) stopped this project on load: the stored sequence
// text is not our roll-up of the tracks and the log does not say the Descript app did it. The
// server refuses every write; this says why and where, and blocks like the foreign-head modal.
// Amber + glyph, never red (colorblind-safe). Reload re-runs the gate against the live head.
function blockOnReturnGate(g: { action: "stop" | "alarm"; message: string } | null | undefined){
  const old=document.getElementById("returngate"); if(old) old.remove();
  if(!g) return;
  const [head,...lines]=g.message.split("\n");
  const o=document.createElement("div"); o.id="returngate";
  o.setAttribute("style","position:fixed;inset:0;z-index:9997;background:rgba(8,10,14,.86);"
    +"display:flex;align-items:center;justify-content:center;font:13px/1.5 system-ui,sans-serif");
  o.innerHTML='<div style="max-width:760px;background:#12161e;border:1px solid #d08b2c;'
    +'border-radius:9px;padding:20px 22px;color:#e6e8ec;box-shadow:0 10px 40px rgba(0,0,0,.6)">'
    +'<div style="font-weight:600;margin-bottom:8px;color:#f0b357">\u26a0 '+(g.action==="alarm"?"The sequence text is not ours: a bug in our tools":"The sequence text is not ours, and the log cannot say why")+'</div>'
    +'<p style="margin:0 0 10px">'+escapeHtml(head)+'</p>'
    +(lines.length?'<pre style="margin:0 0 14px;max-height:40vh;overflow:auto;white-space:pre-wrap;font:12px/1.4 ui-monospace,monospace;opacity:.9">'+escapeHtml(lines.join("\n"))+'</pre>':'')
    +'<p style="margin:0 0 14px;opacity:.8">Edits are refused. <code>descript check</code> shows the same; the docs (fix-runs, document-format) say what to do.</p>'
    +'<button id="rgreload" style="background:#d08b2c;color:#12161e;border:0;border-radius:6px;'
    +'padding:8px 16px;font-weight:600;cursor:pointer">Reload</button></div>';
  document.body.appendChild(o);
  const b=document.getElementById("rgreload");
  if(b) b.addEventListener("click",function(){ b.textContent="Reloading\u2026"; b.setAttribute("disabled","");
    fetch(apiUrl("/reload",{by:PAGE_ID}),{method:"POST"}).then(function(){ location.reload(); },function(){ location.reload(); }); });
}
blockOnReturnGate(BOOT.returnGate);
// ── "this server is running stale code" banner ──────────────────────────────
// The server no longer restarts itself when cli//lib/ change (that used to kill whatever
// edit was in flight). It says so instead, here, until someone applies it — one click, or
// `POST /restart` from a shell. Purple + the ⟳ glyph: distinct from the amber merge alarm
// and the blue tripwire, and never colour-only. Not dismissible — a hidden banner would
// just be a silent stale server again, which is the thing being fixed.
/** The banner's input: the server's stale state (hello / server-stale), or a restart in progress. */
type StaleBanner = { files?: string[]; restarting?: boolean; inflight?: number };
function renderStale(d: StaleBanner | null | undefined){ let el=A("#stalewarn");
  if(!d){ if(el) el.style.display="none"; return; }
  if(!el){ el=document.createElement("div"); el.id="stalewarn";
    el.style.cssText="flex:0 0 auto;padding:9px 14px;background:#1f1630;border-bottom:1px solid #4b2f7a;border-left:4px solid #9b6cff;color:#d8c6ff;font-size:12px";
    const mw=A("#mergewarn"); if(mw&&mw.parentNode) mw.parentNode.insertBefore(el,mw); else document.body.insertBefore(el,document.body.firstChild); }
  el.style.display="block";
  if(d.restarting){ el.innerHTML="<div><span style=\"font-weight:700;margin-right:7px\">⟳</span>restarting the server"
    +(d.inflight?" once the edit in flight finishes…":"…")+" this page reloads itself when it comes back.</div>"; return; }
  const files=(d.files||[]).join(", ");
  el.innerHTML="<div><span style=\"font-weight:700;margin-right:7px\">⟳</span>server code changed"
    +(files?" ("+escapeHtml(files)+")":"")+" — this server is running <b>stale code</b>."
    +" Your edits are safe; it restarts itself after ~3 min of no activity here."
    +" <button id=\"stalego\" style=\"margin-left:8px\">restart now</button>"
    +" <span style=\"opacity:.7\">or <code>POST /restart</code></span></div>";
  const b=A("#stalego");
  if(b) b.onclick=async()=>{ b.disabled=true; b.textContent="restarting…";
    try{ await fetch(apiUrl("/restart",{by:"banner"}),{method:"POST"}); }catch(_){ /* the exit can race the reply */ } }; }
/** "A new client build is ready" — the client-side twin of the server-stale banner, shown
 *  instead of reloading a tab someone is working in. Its own element so it can't clobber (or
 *  be clobbered by) the server-stale banner; both can be up at once and mean different things. */
function renderClientStale(go: () => void){
  if(A("#clientstale")) return;   // already offered — one banner, and the newest bundle is what a reload gets anyway
  const el=document.createElement("div"); el.id="clientstale";
  el.style.cssText="flex:0 0 auto;padding:9px 14px;background:#16202b;border-bottom:1px solid #2f5d7a;border-left:4px solid #4ea3d8;color:#cfe6f5;font-size:12px";
  const mw=A("#mergewarn"); if(mw&&mw.parentNode) mw.parentNode.insertBefore(el,mw); else document.body.insertBefore(el,document.body.firstChild);
  el.innerHTML="<div><span style=\"font-weight:700;margin-right:7px\">⟳</span>a newer FST client is available"
    +" — reloading loses your selection and position, so it is your call."
    +" <button id=\"clientgo\" style=\"margin-left:8px\">reload now</button>"
    +" <button id=\"clientlater\" style=\"margin-left:6px\">later</button></div>";
  const b=A("#clientgo"); if(b) b.onclick=()=>{ (b).disabled=true; b.textContent="reloading…"; go(); };
  const l=A("#clientlater"); if(l) l.onclick=()=>{ el.remove(); };
}
// ── interaction heartbeat ────────────────────────────────────────────────────
// Rendering is client-side, so a human READING or LISTENING makes no requests —
// to the server they look identical to an abandoned tab, and the stale-code
// idle-restart above would land mid-thought. While the human is actually
// interacting (mouse/keys/wheel/playback), tell the server so, at most one
// POST /activity per 30s. Passive capture listeners: zero work while idle,
// `timeupdate` covers long hands-off listening (it fires throughout playback).
const ACTIVITY_PING_MS=30_000;
let lastActivityPing=0;
/** When a human last touched THIS tab. Unlike lastActivityPing (throttled to one POST per
 *  30s) this is exact, because the live-reload decision below turns on it: a tab someone is
 *  working in must not be reloaded out from under them. */
let lastInteractionAt=0;
function pingActivity(){ const now=Date.now();
  lastInteractionAt=now;
  if(now-lastActivityPing<ACTIVITY_PING_MS) return;
  lastActivityPing=now;
  void fetch(apiUrl("/activity"),{method:"POST"}).catch(()=>{ /* server bouncing — SSE hello re-syncs */ }); }
for(const ev of ["pointermove","pointerdown","keydown","wheel"] as const)
  window.addEventListener(ev,pingActivity,{passive:true,capture:true});
// Playback is hands-off listening: the Audio elements are detached (`new Audio()`),
// so no DOM event reaches here — poll the store's playing flags instead. Two boolean
// reads per 30s, only ever one timer; pings only while something is actually playing.
setInterval(()=>{ if(PB.going){ lastActivityPing=0; pingActivity(); } },ACTIVITY_PING_MS);
// comp/thr/pxps/scrollX/totalPx/total/collapse/projName retired into store.state.view (V.*),
// seeded at boot above (total = initialState's asComp(0); its render-truth write is in loadSegs).
// overlay layers — independent per-lane toggles (fold = top comp lane, src = source lane),
// persisted to localStorage. Defaults ≈ the original view (words + boundaries on, rest off).
// Boundary layers are numbered by PROCESS ORDER — raw alignment (0) in, through the
// refinements, to the snapped cut (3) and the silence-padded grab extent build uses (4):
//   0 raw → 1 content (voiced) → 2 tail → 3 snap (the cut) → 4 edit (cut + breathing room)
// STATIC layers — the always-present overlays that don't come from the labeling file:
// the transcript word text, its raw alignment edge, and each clip's pre-snap edge.
// Everything stage-specific (content/tail/snap/edit/kind/fill) is GONE — those are
// now DYNAMIC per-kind layers derived from the labeling file (see VOCAB below).
const LAYERS=[
  {id:"f_words",   lane:"fold",label:"words",            def:1,sw:"#aeb6c4",desc:"transcript word text under the wave (anchored at the raw alignment start)"},
  {id:"f_lints",   lane:"fold",label:"lint marks",       def:1,sw:"#8fb6ff",desc:"one tick per VISIBLE lint finding in the ruler strip — the panel's filters decide which; capped stalk = error, click to select the row"},
  {id:"f_secnames",lane:"fold",label:"section names",    def:1,sw:"#d5dae5",desc:"each section's heading and length over the wave, from too far out to edit; click one to go into it"},
  {id:"f_secshade",lane:"fold",label:"section shading",  def:1,sw:"#2b3343",desc:"every other section on a lighter ground, from too far out to edit, so their sizes show"},
  {id:"f_wordlines",lane:"fold",label:"0 \u00b7 raw bound",def:0,sw:"rgba(255,255,255,0.5)",desc:"the RAW alignment edge (transcript word start), what comes IN"},
  {id:"f_raw",     lane:"fold",label:"raw clip edge",    def:0,sw:"#ff5cf0",desc:"each CLIP's pre-snap edge (first/last word's raw edge) + the band snap/carry moved it"},
  {id:"s_words",   lane:"src", label:"words",            def:1,sw:"#aeb6c4",desc:"every word of each track, incl. cut material (raw alignment start): its text where it fits, else a tick, else a count (+7) \u2014 hover for the words. Plain = in the sequence \u00b7 \u2702 = cut by a clip edge \u00b7 blue, dashed or hollow = on the track, not in the sequence \u00b7 orange, struck through or \u2715 = under a silence"},
  {id:"s_wordlines",lane:"src",label:"0 \u00b7 raw bound",def:0,sw:"rgba(190,208,235,0.7)",desc:"the RAW alignment edge (transcript word start) per track, what comes IN"},
  {id:"s_raw",     lane:"src", label:"raw clip edge",    def:0,sw:"#ff5cf0",desc:"each CLIP's pre-snap edge (raw alignment word edges) + the band snap/carry moved it"},
  {id:"s_free",    lane:"src", label:"edge freedom",     def:0,sw:"#3b7fe0",desc:"word edges by FREEDOM (tile.py v5): solid BLUE = dips to the noise floor (free \u2014 a real pause, removable cleanly), dashed ORANGE = embedded in continuous speech. A word free on BOTH sides gets a blue underlay. Hover-zoom to see the per-edge dB above floor."},
];
// layerOn retired into PF.layerOn (store.state.prefs; initialState seeds {}), seeded here from fstLayers.
try{ const sv=JSON.parse(localStorage.getItem("fstLayers")||"{}"); LAYERS.forEach(l=>PF.layerOn[l.id]=(l.id in sv)?!!sv[l.id]:!!l.def); }
catch(e){ LAYERS.forEach(l=>PF.layerOn[l.id]=!!l.def); }
function saveLayers(){ try{ localStorage.setItem("fstLayers",JSON.stringify(PF.layerOn)); }catch(e){} }

// ── Dynamic label layers — one for each kind /vocab names ────────
// The label kinds present (word, silence, noise), and one per status of the review marks
// (mark:<status>), each with a hasText flag: one toggle + colour per (lane, kind).
// VOCAB retired into PF.vocab (store.state.prefs; initialState seeds []); [{kind,hasText}] from /vocab
// Fetch the vocab once: seed layerOn for any new (lane,kind) key (default OFF, like the
// old bound layers), preserving persisted values, then rebuild the sidebar + redraw.
apiGet("/vocab",{comp:V.comp}).then(d=>{ PF.vocab=d.kinds||[];
  let sv: Record<string,unknown>={}; try{ sv=JSON.parse(localStorage.getItem("fstLayers")||"{}"); }catch(e){}
  for(const lane of ["fold","src"]) for(const L of PF.vocab){ const k=labelKey(lane,L.kind);
    if(!(k in PF.layerOn)) PF.layerOn[k]=(k in sv)?!!sv[k]:L.kind.startsWith("mark:"); }   // review marks default ON — they exist to be seen
  buildSidebar(); draw(); drawSrc();
}).catch(()=>{});
// rms retired into PF.rms (store.state.prefs; initialState seeds false); waveform shape: false=min/max peaks, true=RMS energy contour
// segs/layout/sel retired into V.* (store.state.view; initialState seeds []/[]/-1).
// Optimistic edit state: findings the user just applied (hidden from renderProbs until
// the next authoritative /lint). Whether the next reconcile must dump peak tiles
// (track-level edits / undo — comp-level cuts keep them) is `touched` on the page's sync effects.
// pendingCleared (findings the user just applied) retired into PR.pendingCleared (store.state.problems; initialState seeds an empty Set()).
// viewSig/words/srcWords/refTracks/refClips/srcRef retired into V.* (store.state.view):
//   viewSig   — signature of the last-rendered derived view (see loadSegs)
//   words     — word boundaries (comp time), drawn when zoomed in enough
//   srcWords  — ALL words in source time (incl. cut and silenced material), {t,e,w,k,state}
//   refTracks — refId -> per-track display names (source-panel lanes per ref)
//   refClips  — refId -> per-lane [[lo,hi],…] audio-tau source spans (legal redact regions)
//   srcRef    — refId the srcWords overlay belongs to (main combined sequence)
// wordRange → widgets/fold.ts; rangeIn → client/util.ts; the whole playback family (PB slice + the
// `media` holder + play/window/follow/status + the rAF tick loop) → widgets/transport.ts, created as
// `transport` in boot below.
// probSrcRange retired into PR.* (store.state.problems; initialState seeds null):
//   probSrcRange — the active problem's [srcStart, srcEnd] in source time, drawn as a band in the source lane (branded [SeqT,SeqT])
// probRange is GONE (docs/audition-design.md): a lint click arms the audition range
// (PB.audRange, transport-owned) and the fold highlight renders from that — one range concept.
// srcW0/srcW1 (source lane on-screen window, sequence clock) retired into IX.* (store.state.interaction; initialState seeds 0/0).
// source-panel focus: when on, the bottom panel is driven independently of comp playback —
// scrub/pan/zoom freely and play raw source audio (across clip boundaries). Click the top
// fold lane (or Esc) to relock it back to following the composition.
// srcFocus/srcPxps/srcCenter/srcHead live in PB (store.state.playback).
// Per-track redact is an EDGE drag, mirroring the top-bar trim: you grab a clip's
// edge in one lane and pull it inward; the silenced span is clamped to that clip's
// own [lo,hi] (refClips), so the gesture can never land in the dead space between
// clips (the "no audio tau covers" gap). Always subtractive — there is no outward
// (additive) direction, unlike the top-bar trim.
// srcEdge (active edge drag), hoverSrcEdge (hovered clip edge)
// retired into IX.* (store.state.interaction; plain gesture state, initialState seeds null/null/false).
// What the source panel shows is its last frame (client/source-frame.ts), read through sourceLane.frame().
// (The pool-chip's live setTimeout `removeArm` moved with updateRemoveAll into widgets/problems.ts.)
// srcWinS0/srcWinS1/srcLoadingNext live in PB; srcAudio/srcURL live in `media` (widgets/transport.ts).

// ── fold widget forwarders ─────────────────────────────────────────
// The fold geometry/paint/nav lives in widgets/fold.ts; these hoisted forwarders are the late-
// binding seam for the callers CONSTRUCTED BEFORE fold (transport/edits take compToX/clampScroll/
// ensureVisible/jumpTo/segAtBiasAfter/draw/clearSel via deps) plus the main.ts-resident
// callers (loadSegs/collapse/hash use compToX/clampScroll/relayout/draw). They only run after boot
// (first paint is loadDoc().then(loadSegs) at the very end), so `fold` is live. Forwarders whose sole
// caller was a POST-fold construction (the sourceLane deps) were dropped — those deps reference
// fold.* directly.
function compToX(t: CompT){ return fold.compToX(t); }
function segAtBiasAfter(t: CompT){ return fold.segAtBiasAfter(t); }
function ensureVisible(t: CompT){ fold.ensureVisible(t); }
function jumpTo(t: CompT){ fold.jumpTo(t); }
/** To a place of any composition: `t` of `comp`. */
function goTo(comp: string, t: CompT){
  if(comp===""||comp===V.comp){ jumpTo(t); return; }
  if(![...pick.options].some((o)=>o.value===comp)){ showHint("the composition \""+comp+"\" is not here any more",true); return; }
  V.comp=comp; for(const o of pick.options) o.selected=(o.value===comp);
  void Promise.resolve(switchComp()).then(()=>{ jumpTo(t); }); }
function relayout(){ fold.relayout(); }
function clampScroll(){ fold.clampScroll(); }
function draw(){ if(MM.mode) musicLane.draw(); else fold.draw(); }
function clearSel(){ marquee.clear(); }

function setBusy(msg?: string){ A("#busymsg").textContent=msg||"loading\u2026"; A("#busy").classList.add("on"); }
function clearBusy(){ A("#busy").classList.remove("on"); }

/** the composition the view was last derived for: another draw of it keeps the user's place */
let drawnFor="";
const viewOf=()=>SY.page.project+"|"+V.comp;
function loadSegs(quiet=false, touched: Touched=null){
  if(!quiet) setBusy("loading composition \u2014 fetching audio if needed\u2026");
  // On a QUIET (post-edit) refresh, keep the user's place: which clip is selected and the
  // source-panel focus/scroll. A redact is length-preserving and keeps the comp tau ids, so
  // we can re-find the same clip by tauId (else nearest sourceStart) instead of blanking the
  // source panel to "select a segment above" after every edit.
  const was = V.segs[V.sel];
  const keep = quiet ? {tauId:was?.type==="kept"?was.tauId:null, srcStart:was&&isSourced(was)?was.sourceStart:null,
    srcFocus:PB.srcFocus, srcHead:PB.srcHead, srcCenter:PB.srcCenter, srcPxps:PB.srcPxps} : null;
  // Data source: local derivation from the client-held doc (A2). `apply` takes the derived
  // view shape — the selection-survival block, cache handling, and DOM/relayout below.
  const apply=(d: DerivedView)=>{
    // Confirm refreshes as a visual NO-OP: the optimistic path already rendered the final
    // state, so when the post-confirm refetch derives the SAME view (the normal case), skip
    // the destructive rebuild entirely — no sel reset, no relayout, no redraw, no srcFocus
    // blank. The screen only changes when the server actually disagreed with what's shown.
    // (`touched` forces the full path: the pixels need repainting even if the segment geometry
    // is unchanged, e.g. undo of a redact.)
    // refScenes is in the no-op sig: a track redact changes NO comp geometry, but the lane
    // scene (and the reality play schedule derived from it) moved — that must reach V,
    // not early-return.
    const sig=JSON.stringify(d.segments)+"§"+d.total+"§"+((d.words||[]).length)+"§"+(d.srcRef||"")+"§"+JSON.stringify(d.refScenes||{})+"§"+d.srcWords.length+"§"+d.srcWords.filter((w)=>w.state!=="played").map((w)=>w.state+w.t).join()+"§"+JSON.stringify(d.sections)+"§"+JSON.stringify(d.beds);
    drawnFor=viewOf();
    if(quiet&&!touched&&sig===V.viewSig){
      clearBusy();
      if(PR.rows.length){ problems.buildChips(); problems.renderProbs(); }
      problems.loadLint();
      return;
    }
    V.viewSig=sig;
    V.segs=d.segments; V.sections=d.sections; V.beds=d.beds; V.total=asComp(d.total); V.words=(d.words||[]).slice().sort((a,b)=>a.t-b.t); V.srcWords=d.srcWords||[]; V.srcWordsByRef=d.srcWordsByRef||{}; V.refTracks=d.refTracks||{}; V.refTrackIds=d.refTrackIds||{}; V.refAssets=d.refAssets||{}; V.refClips=d.refClips||{}; V.srcRef=d.srcRef||null; V.refScenes=d.refScenes||{}; V.removedSpans=d.removedSpans||{}; V.gapKinds=d.gapKinds||{}; V.sel=-1;
    // Peak/blend tiles are keyed by SOURCE-clock window: comp-level edits (cut/trim)
    // don't change source audio, so their tiles stay valid — keeping them kills the
    // full-canvas blank+repaint on every reconcile. Track-level edits (redact/spread/
    // restore) and undo/redo change sequence audio → those flag a real clear.
    if(!quiet){ peaksInvalidate("all"); }
    else if(touched){ peaksInvalidate(touched); }
    else { clearFetchQueue(); }   // the audio is what it was: tiles stay, and those on their way are good
    transport.resetSrcPanel();   // pause + clear source-panel play/focus/window (media holder lives in widgets/transport.ts now)
    if(keep){ // restore selection + source focus across the edit refresh
      let i=keep.tauId!=null?V.segs.findIndex(s=>s.type==="kept"&&s.tauId===keep.tauId):-1;
      if(i<0 && keep.srcStart!=null){ let bd=1e9; for(let j=0;j<V.segs.length;j++){ const s=V.segs[j]; if(s.type!=="kept")continue; const dd=Math.abs(s.sourceStart-keep.srcStart); if(dd<bd){bd=dd;i=j;} } }
      if(i>=0){ V.sel=i; if(keep.srcFocus){ PB.srcFocus=true; PB.srcHead=keep.srcHead; PB.srcCenter=keep.srcCenter; PB.srcPxps=keep.srcPxps; A("#src").classList.add("focused"); } } }
    A("#hdr").textContent=d.sections.length?"":V.projName+" \u00b7 "+d.comp;   // its sections stand there instead (widgets/sections.ts)
    const kept=V.segs.filter(s=>s.type==="kept").length, cuts=V.segs.filter(s=>s.type==="visible-cut").length;
    A("#stat").textContent=(d.sections.length?"":" \u00b7 ")+kept+" kept / "+cuts+" visible-cut / "+V.segs.length+" segs";
    relayout(); drawSrc(); if(MM.mode) musicLane.draw();   // relayout draws the cutting lane only
    clearBusy(); bootMark("first-draw");
    // Row list truth WITHOUT waiting for the server relint (~1.4s): re-render now from
    // the previous LINT minus the rows just applied (pendingCleared — we know they're
    // gone). Stale rows' compTimes can be off by the cut length until /lint lands.
    if(quiet&&PR.rows.length){ problems.buildChips(); problems.renderProbs(); }
    problems.loadLint();
  };
  // Synchronous local derive off store.doc.resolved — no network. Kept Promise-returning so
  // callers (applyHash, picker, redraw, threshold buttons) are untouched (A2).
  const rp=store.state.doc.resolved, rc=rp?pickCompByName(rp.compositions,V.comp):null;
  const d=rp&&rc?deriveView(rp,rc,{threshold:V.thr}):{comp:V.comp,total:0,segments:[],words:[],srcWords:[],srcWordsByRef:{},refTracks:{},refTrackIds:{},refAssets:{},refClips:{},srcRef:null,refScenes:{},removedSpans:{},gapKinds:{},sections:[],beds:[]};
  return Promise.resolve().then(()=>apply(d)).catch(e=>{ clearBusy(); A("#hdr").textContent="derive failed: "+e; });
}

// The fold geometry/tile/paint/nav family lives in widgets/fold.ts; the source painter + #src
// handlers + edge-drag in widgets/source-lane.ts. main.ts keeps this
// forwarding drawSrc() so every existing caller + REG_CTX targets the same name; it delegates to the
// sourceLane widget created in boot below (whose own handlers also call it), defined before any paint
// fires (loadDoc().then(loadSegs) at boot), so the forward is always live.
function drawSrc(){ if(!MM.mode) sourceLane.drawSrc(); }

// ── inline editing — drag a kept clip's edge to TRIM (op 1), or use a mute row's
// "Redact {track}" action (op 2). Only active with --allow-write. Like Descript: edge
// handles + ew-resize cursor, word-boundary snap, the trimmed span greyed (not vanished),
// visible undo.
const EDIT=ALLOWWRITE;
// (the footer ? shortcuts popover is gone — the rail's keys tab is the keyboard surface;
// feature-detect keeps the bundle booting against an old server's chrome that still has it)
{ const hb=A("#helpBtn"); if(hb) hb.onclick=(e: Event)=>{ e.stopPropagation(); A("#helpPop")?.classList.toggle("on"); }; }
document.querySelectorAll<HTMLElement>(".thr").forEach(b=>b.onclick=()=>{V.thr=Number(b.dataset.t);document.querySelectorAll(".thr").forEach(x=>x.classList.toggle("on",x===b));void loadSegs();});


A("#collapse").classList.toggle("on",V.collapse); A("#thrgrp").style.opacity=V.collapse?"0.4":"1"; // reflect default-on
A("#collapse").onclick=()=>{ V.collapse=!V.collapse; A("#collapse").classList.toggle("on",V.collapse);
  A("#thrgrp").style.opacity=V.collapse?"0.4":"1";
  const on=V.segs[V.sel], anchor=PB.going?.on==="comp"?PB.headC:on?.playable?on.outStart:asComp(0);
  relayout(); const W=A("#fold").clientWidth, px=compToX(anchor); if(px>=0){ V.scrollX=px-W/2; clampScroll(); } draw();
};

// ── playback ──
// The comp + source transports (play/window/follow, focusSrc/unfocusSrc, srcToComp/followTopFromSrc)
// live in widgets/transport.ts; the PREVIEW_MIX A/B mixer in widgets/preview-ab.ts (created as
// `preview` in boot below — main.ts keeps only two seams: onOptimisticConfirm's pvRecheckHint and the
// __previewAB test hook); the #src canvas handlers + per-track edge-drag in widgets/source-lane.ts,
// which dispatch exec("edit.redactTrack"|"edit.restoreTrack", …).

// ── overlay-layers sidebar ──
function buildSidebar(){ const root=A("#layerlist"); if(!root)return; root.innerHTML="";
  const groups=[["fold","Fold lane (composition)"],["src","Source lane"]];
  for(const [lane,title] of groups){
    const g=document.createElement("div"); g.className="lgroup";
    const h=document.createElement("div"); h.className="gh"; h.textContent=title; g.appendChild(h);
    for(const l of LAYERS){ if(l.lane!==lane)continue;
      const row=document.createElement("label"); row.className="lrow"; row.title=l.desc||l.label;
      const cb=document.createElement("input"); cb.type="checkbox"; cb.checked=LON(l.id);
      cb.onchange=()=>{ PF.layerOn[l.id]=cb.checked; saveLayers(); draw(); drawSrc(); };
      const sw=document.createElement("span"); sw.className="sw"; sw.style.background=l.sw;
      const ln=document.createElement("span"); ln.className="ln"; ln.textContent=l.label;
      row.appendChild(cb); row.appendChild(sw); row.appendChild(ln); g.appendChild(row); }
    // dynamic per-kind rows — one per discovered label kind (from /vocab)
    for(const L of PF.vocab){ const id=labelKey(lane,L.kind);
      const row=document.createElement("label"); row.className="lrow";
      row.title=(L.hasText?"text + range":"range")+" label \u2014 "+L.kind;
      const cb=document.createElement("input"); cb.type="checkbox"; cb.checked=LON(id);
      cb.onchange=()=>{ PF.layerOn[id]=cb.checked; saveLayers(); draw(); drawSrc(); };
      const sw=document.createElement("span"); sw.className="sw"; sw.style.background=labelColour(L.kind).line;
      const ln=document.createElement("span"); ln.className="ln"; ln.textContent=L.kind;
      row.appendChild(cb); row.appendChild(sw); row.appendChild(ln); g.appendChild(row); }
    root.appendChild(g);
  }
}
// ── right rail + tabbed sidebar (VS Code activity-bar style) ─────────────────
// ONE slide-out with vertical tabs: keys (the live keyboard surface, default) and layers.
// The rail is always visible; opening PUSHES the layout (body.sbopen padding) so canvases
// and the problems table are never covered — relayout() reflows them. All new-chrome
// wiring feature-detects its elements: the bundle rebuilds per request, so it must boot
// cleanly against an older server's page chrome (no #rail — the old footer #layersBtn,
// if the chrome still has one, keeps working as a layers-tab opener).
type SbTab="keys"|"layers";
let sbTab: SbTab="keys";
function showTab(tab: SbTab){ sbTab=tab;
  const kl=A("#keylist"), ll=A("#layerlist"), tt=A("#sbtitle");
  if(kl) kl.style.display=tab==="keys"?"":"none";
  if(ll) ll.style.display=tab==="layers"?"":"none";
  if(tt) tt.textContent=tab==="keys"?"KEYS — AVAILABLE NOW":"OVERLAY LAYERS";
  syncRail(); syncKeysTimer(); }
function syncRail(){ const on=A("#sidebar").classList.contains("open");
  A("#railKeys")?.classList.toggle("on",on&&sbTab==="keys");
  A("#railLayers")?.classList.toggle("on",on&&sbTab==="layers");
  A("#layersBtn")?.classList.toggle("on",on&&sbTab==="layers"); }
function openSidebar(o?: boolean){ const sb=A("#sidebar"); const on=(o===undefined)?!sb.classList.contains("open"):o;
  sb.classList.toggle("open",on);
  document.body.classList.toggle("sbopen",on&&!!A("#rail"));   // push layout (new chrome only)
  syncRail(); syncKeysTimer();
  relayout(); drawSrc(); if(MM.mode) musicLane.redraw(); }   // the push changes every lane's clientWidth
const railTab=(tab: SbTab)=>()=>{ const open=A("#sidebar").classList.contains("open");
  if(open&&sbTab===tab) openSidebar(false); else { showTab(tab); openSidebar(true); } };
if(A("#railKeys")) A("#railKeys").onclick=railTab("keys");
if(A("#railLayers")) A("#railLayers").onclick=railTab("layers");
{ const old=A("#layersBtn"); if(old) old.onclick=()=>{ showTab("layers"); openSidebar(); }; }
A("#sbclose").onclick=()=>openSidebar(false);
buildSidebar();

// ── keys panel (second slide-out): the LIVE keyboard surface ─────────────────
// Renders straight from KEYMAP — every row with a `hint`, lit or dimmed by its `when`
// state gate (blue dot + brightness, never colour-pair-coded). Refreshes on a light
// interval only while open, so arming a range / selecting a marquee updates it live.
const HOW_TO: readonly (readonly [string, string])[] = [
  ["Fix a cut:","↓ goes to the next cut (or click its edge), ← → move it a word, Space plays across it. Option with ← → moves it a hair."],
  ["Which side:","each cut has two stops: the end of the clip on the left, then the start of the one on the right. The label by the line says which."],
  ["Cut out a stretch:","click where it starts, Shift-click where it ends, then Delete. Shift-click again to move the nearer end."],
  ["Add space:","↓ to the cut, then . for a quarter second more, , for less. Or right-click where it should go."],
  ["Mute one mic:","the same in that mic's lane below."],
  ["Trim by ear:","stop at the spot, then [ drops everything in the clip before it, ] everything after."],
  ["Get around:","two fingers to scroll, pinch to zoom. The section's name above the lane lists them all; Episode shows the whole of it."],
  ["Changed your mind:","Esc before it saves, ⌘Z after. A run of arrows, or of . and , is one undo."],
];
const MUSIC_HOW_TO: readonly (readonly [string, string])[] = [
  ["Move a bed:","drag its middle. It snaps to the start and end of words, and so does the note it lands on (\u25c6). \u2325 for anywhere."],
  ["Set its level:","drag the white line up or down. All of the bed goes, and keeps its shape."],
  ["Make it longer:","drag either end. It goes by whole bars, and the ending stays whole."],
  ["Push the speech apart:","S splits at the playhead, or at the edge of the word it is in. Then drag the clip after it: right for space, left to take it out. All after it goes along."],
  ["Under music:","the clip's first word snaps to the bars (lines) and beats (dots). It snaps to whole bars of space too, where a bed lands on a later line: the bed gets as much longer, and still lands."],
  ["Where it lands:","\u25c6 is on the end of a spoken line, \u25c7 is off it, and says by how much."],
  ["Get around:","scroll to move, pinch to zoom, or drag along the strip on top."],
  ["Changed your mind:","Esc while dragging, \u2318Z after. A drag is one undo."],
];
function buildKeysPanel(){
  const root=A("#keylist"); root.innerHTML="";
  // First, because it is what someone fighting the trackpad opens this panel for.
  if(EDIT){ const how=document.createElement("div"); how.className="kstatic khow";
    const h=document.createElement("div"); h.className="gh"; h.textContent=MM.mode?"music mode":"cutting without dragging"; how.appendChild(h);
    for(const [name,steps] of MM.mode?MUSIC_HOW_TO:HOW_TO){ const p=document.createElement("div"); p.className="khowto";
      const b=document.createElement("b"); b.textContent=name; p.append(b," "+steps); how.appendChild(p); }
    root.appendChild(how); }
  for(const b of rowsIn(KEYMAP,MM.mode)){ if(!b.hint) continue;
    const on=b.when?b.when():true;
    const row=document.createElement("div"); row.className="krow"+(on?"":" koff");
    const dot=document.createElement("span"); dot.className="kdot"; dot.textContent=on?"●":"·";
    dot.title=on?"available now":"needs its context (armed finding / range / selection)";
    const kb=document.createElement("kbd"); kb.textContent=b.key;
    const tx=document.createElement("span"); tx.className="ktext"; tx.textContent=typeof b.hint==="function"?b.hint():b.hint;
    row.appendChild(dot); row.appendChild(kb); row.appendChild(tx); root.appendChild(row); }
  if(MM.mode) return;   // the pointer is what the lines above are about
  // pointer/wheel affordances — always available, not KEYMAP rows
  const g=document.createElement("div"); g.className="kstatic";
  const st=(k: string,t: string)=>{ const r=document.createElement("div"); r.className="krow";
    const d=document.createElement("span"); d.className="kdot"; d.textContent="●";
    const kb=document.createElement("kbd"); kb.textContent=k;
    const tx=document.createElement("span"); tx.className="ktext"; tx.textContent=t;
    r.appendChild(d); r.appendChild(kb); r.appendChild(tx); g.appendChild(r); };
  const gh=document.createElement("div"); gh.className="gh"; gh.textContent="pointer"; g.appendChild(gh);
  st("click","seek · a lint row click arms its finding");
  st("⇧ click","select from the playhead to here");
  st("right-click","a clip: split it, or put space there · a cut: add space · a space: take it out");
  st("drag a cut","its top is the left clip's end, its bottom the right clip's start; on a tall lane its middle (blue ◂▸) pulls the two apart");
  st("drag a space","either end (striped) makes it longer or shorter; to nothing takes it out");
  st("scroll","move along the lanes");
  st("⇧ scroll / pinch","zoom the lanes");
  st("⌥ drag","trim without snapping to words");
  st("a / s / d","A/B preview while hovering its ▶ row");
  root.appendChild(g);
  // Where else you can go. One entry, and it is here because this panel is where you look
  // when you don't know how to get somewhere — the toolbar link is easy to miss precisely
  // when you most need it. A real anchor, not a hint row: it is clickable from here.
  const ep=/\d+/.exec(V.projName||"");
  if(ep){ const o=document.createElement("div"); o.className="kstatic";
    const oh=document.createElement("div"); oh.className="gh"; oh.textContent="other views"; o.appendChild(oh);
    const r=document.createElement("div"); r.className="krow";
    const d=document.createElement("span"); d.className="kdot"; d.textContent="●";
    const a=document.createElement("a"); a.href=u("/chain/"+ep[0]); a.target="_blank"; a.rel="noopener";
    a.className="ktext"; a.style.color="var(--accent)"; a.style.textDecoration="none";
    a.textContent="audio chain for ep "+ep[0]+" \u2197";
    a.title="every stage of the tape (source \u2192 normalize \u2192 gate \u2192 enhance), stacked and time-synced";
    r.appendChild(d); r.appendChild(a); o.appendChild(r); root.appendChild(o); }
}
// live refresh only while the sidebar is open ON the keys tab (and the chrome has one)
let keysTimer: number|undefined;
function syncKeysTimer(){ const on=A("#sidebar").classList.contains("open")&&sbTab==="keys"&&!!A("#keylist");
  if(keysTimer!==undefined){ clearInterval(keysTimer); keysTimer=undefined; }
  if(on){ buildKeysPanel(); keysTimer=window.setInterval(buildKeysPanel,300); } }
// default: keys tab, panel OUT (new chrome only — old chrome has no keys tab).
// Deferred a tick: buildKeysPanel reads KEYMAP, a const declared further down this
// module — running synchronously here would hit the temporal dead zone.
if(A("#rail")&&A("#keylist")) setTimeout(function(){ showTab("keys"); openSidebar(true); },0);
// the r key keeps its meaning: toggle the raw-edits layer on BOTH lanes at once.
function toggleRaw(){ const on=!(LON("f_raw")&&LON("s_raw")); PF.layerOn.f_raw=on; PF.layerOn.s_raw=on; saveLayers(); buildSidebar(); draw(); drawSrc(); }
function toggleRms(){ PF.rms=!PF.rms; A("#rmsBtn").classList.toggle("on",PF.rms); draw(); drawSrc(); }
A("#rmsBtn").onclick=toggleRms;
// ── command table ──────────────────
// One dispatch point: keyboard, clicks, and test hooks invoke by id through exec().
// Registration is this explicit ordered array (greppable, no auto-discovery). Each widget
// registers its own commands and wires its own DOM in mount(); Ctx hands widgets the
// sanctioned draw handles.
const REG_CTX: Ctx = { drawSrc };
// The playback transport is a real widget now: it owns the PB slice + the `media` holder
// and registers play.toggle/focus.source/focus.comp/goto (starting the rAF tick loop at
// mount). main.ts drives it through the exported methods aliased below (dropAudioWindows/startAt/
// audition/focusSrc/unfocusSrc/srcStartAt/followTopFromSrc/updateStatus), and calls transport.
// resetSrcPanel/pauseComp for the two inline media sequences in loadSegs / the project picker. Its
// main-resident needs ride in on this deps object: the DIRECT draw (not scheduleDraw — see the
// widget header) and the fold geometry/nav compToX/clampScroll/ensureVisible/jumpTo
//. fmt is imported from client/util.ts by the widget itself. drawSrc arrives via REG_CTX at mount.
const transport = createTransport({ draw, compToX, clampScroll, ensureVisible, jumpTo, musicLoaded: () => musicLane.redraw() });
const { dropAudioWindows, updateStatus, startAt, audition, toggleSolo, focusSrc, unfocusSrc, srcStartAt, followTopFromSrc } = transport;
// The edits controller (NOT a widget) owns the whole edit surface. Created here — after
// transport (it uses dropAudioWindows directly) but before the other widgets, since problems
// takes its queueRow. Its widget-sourced deps that don't exist yet
// (problems renderProbs/buildChips, preview pvRecheckHint) ride in as late-
// binding closures — the same trick fold uses for sourceFrame (only invoked during gestures/edits, well
// after boot). Its main-resident deps are hoisted functions (loadDoc/renderWarnings/blockPage) + the fold forwarders + the EDIT flag (fmt is imported from util.ts by the controller).
const edits = createEditsController({
  fetchDoc: loadDoc, savedCopy, offlineEdits: BOOT.offlineEdits, loadLint: () => { problems.loadLint(); }, goTo, redraw: (touched) => loadSegs(drawnFor===viewOf(), touched), neverLoaded, block: blockPage, renderWarnings, EDIT,
  clearSel, draw, drawSrc, segAtBiasAfter, ensureVisible,
  dropAudioWindows,
  renderProbs: () => problems.renderProbs(),
  rowChanged: () => problems.rowChanged(),
  buildChips: () => problems.buildChips(),
  pvRecheckHint: (op) => preview.pvRecheckHint(op),
});
const { setEditDepths, setHealth, queueRow } = edits;
// __optimisticStats stays exposed FROM main.ts (frozen hook shape) off the controller's stats object.
try{ window.__optimisticStats=edits.optimisticStats; }catch(_){}
try{ window.__docCache=docCacheStats; }catch(_){}
// The marquee (widgets/marquee.ts) serves both lanes, so it is made first and reads their frames
// late: a gesture or a draw comes only after both exist.
const marquee = createMarquee({ foldFrame: () => fold.frame(), sourceFrame: () => sourceLane.frame(), draw, drawSrc, EDIT });
// The fold lane (widgets/fold.ts). REG_CTX, transport and edits reach it through the hoisted
// forwarders above, because they are created first.
const sections = createSections();   // Episode › the section, above the lane
const musicStrip = createMusicStrip();
const fold = createFold({ startAt, audition, unfocusSrc, marquee, atSection: sections.at, drawn: musicStrip.draw, EDIT });
// The source panel (widgets/source-lane.ts).
const sourceLane = createSourceLane({ updateStatus, toggleSolo, focusSrc, srcStartAt, followTopFromSrc,
  updateZoomLabel: fold.updateZoomLabel, marquee, EDIT });
// The Problems panel is a real widget now: it owns the PR slice + PROBNAV + the
// tombstone row, and calls back into the still-here edit/fold code via the command stubs
// registered below (edit.* / fold.showRange). Its non-command, non-slice needs ride in on this
// deps object (queueRow, the EDIT flag, the project id, the boot hesitation lexicon; fmt is imported from util.ts).
const problems = createProblems({ queueRow, EDIT, projectId: () => SY.page.project, hesitations: BOOT.hesitations });
// The A/B redact-audition mixer is a real widget now: it owns the pv holder + the a/s/d
// keyboard and registers preview.addABButton itself. main.ts drives it through the returned methods
// (pvRecheckHint from onOptimisticConfirm; the __previewAB hook below). Its main-resident needs ride
// in on this deps object (audition + the isRedact/probKey classifiers).
const preview = createPreviewAB({ audition, isRedact, probKey });
// The picked edge and its arrow keys (widgets/edge-pick.ts).
const edgePick = createEdgePick({ showEdge: fold.showEdge, dropEdge: fold.dropEdge, dropSpace: fold.dropSpace, draw, drawn: ()=>edits.drawn(), EDIT });
// Music mode (widgets/music.ts): the beds, and the speech over them. While it is on, draw() is its.
const musicLane = createMusic({ startAt, pauseComp: transport.pauseComp, audio: transport.music, back: () => { relayout(); ensureVisible(PB.headC); draw(); drawSrc(); }, changed: markMusic, EDIT });
const WIDGETS: Widget[] = [
  // transport: owns play.toggle/focus.source/focus.comp/goto + the tick loop;
  // its mount wires #play/#speed/#goto/#gotoBtn and captures drawSrc from Ctx.
  transport.widget,
  // source-lane: owns srcWindow/drawSrc/#src handlers/edge-drag; its mount wires the #src
  // canvas listeners. No commands of its own — its edge-drag commit dispatches through edit.* below.
  sourceLane.widget,
  { id:"layers", mount(){}, commands:[
    { id:"layers.toggleRaw", run(){ toggleRaw(); } },
  ] },
  problems.widget,
  // edits controller (NOT a widget but registers through the Widget interface): owns ALL
  // edit.* commands (edit.trim/redactTrack/restoreTrack/spread/fillerCut/ignore/undo/redo/
  // deleteSel/silenceSel/removePool) + sel.deleteOrSilence, exec'd from problems.ts / source-lane.ts /
  // fold.ts / the keyboard. Its mount wires the #undo/#redoBtn buttons + the boot edit-badge/depths.
  edits.widget,
  // The preview widget registers preview.addABButton itself.
  preview.widget,
  // fold (the last canvas): owns the fold-lane geometry/paint/nav/gestures + the #fold
  // handlers. It registers fold.showRange (jumpToProblem, was main.ts's stub) itself.
  fold.widget,
  // marquee: the selection on either lane and its bar; registers sel.clear.
  marquee.widget,
  // edge-pick: the picked edge; registers edge.pick, edge.go, edge.move, edge.space and edge.clear.
  edgePick,
  // cut-menu: the lane's right-click menu. No commands of its own.
  createCutMenu({ frame: fold.frame, draw, EDIT }),
  // sections: the breadcrumb and its list; registers section.tip.
  sections.widget,
  musicLane.widget,
  // music-strip: where there is music, under the fold lane. No commands of its own.
  musicStrip.widget,
];
for(const w of WIDGETS){ register(w); w.mount(REG_CTX); }
// ── the keyboard surface, as a TABLE ──────────────────────────────────
// One row per binding, in PRECEDENCE order: the first row that matches and is not held off by focus
// wins (client/keymap.ts). Only the action goes through exec(); adding a key = adding one row.
/** The armed finding's stretch on the sequence clock, padded 1.5 s each side: what keys 1/2
 *  play from one track. Null when nothing is armed or the row's span is on another clock. */
function soloSpan(): [SeqT, SeqT] | null { const f=PB.audFinding;
  if(!f||f.spanClock!=="seq"||f.srcStart==null||f.srcEnd==null) return null;
  return [asSeq(Math.max(0,f.srcStart-1.5)), asSeq(f.srcEnd+1.5)]; }
const findingState=(): FindingState=>({ armed:problems.armedOffer(), question:problems.hasQuestion(), solo:soloSpan()?V.srcNames.slice(0,2):[], frozen:SY.frozen });
function findingKey(k: FindingKey): KeyBinding { return { key:k.key, hint:()=>k.hint(findingState()), when:()=>k.lit(findingState()), not:takesLetters,
  match:e=>findingCommand(k,e,findingState())!==null, run:e=>{ const c=findingCommand(k,e,findingState()); if(!c) return;
    if("solo" in c){ const sp=soloSpan(); if(!sp) return; if(PB.soloTrack!==c.solo) toggleSolo(c.solo); focusSrc(sp[0]); srcStartAt(sp[0]); }
    else if(c.id==="problems.answerMark") exec(c.id,c.choice); else exec(c.id); } }; }
const plain=(e: KeyboardEvent)=>!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.shiftKey;
const KEYMAP: KeyBinding[] = [
  // ⌘Z/⌃Z undo · ⇧⌘Z/⇧⌃Z or ⌃Y redo — the standard pair. preventDefault keeps the browser's
  // own text-field undo from firing; doUndo/doRedo self-guard on SY.editAvail (and the server
  // no-ops a reversal with no target), so this is safe to dispatch unconditionally outside inputs.
  { key:"⌘Z / ⇧⌘Z", hint:"undo / redo the last edit", music:"too", match:e=>(e.metaKey||e.ctrlKey)&&!e.altKey&&(e.key==="z"||e.key==="Z"), not:typesText, prevent:true,
    run:e=>exec(e.shiftKey?"edit.redo":"edit.undo") },
  { key:"⌃Y redo", music:"too", match:e=>(e.metaKey||e.ctrlKey)&&!e.altKey&&!e.shiftKey&&(e.key==="y"||e.key==="Y"), not:typesText, prevent:true,
    run:()=>exec("edit.redo") },
  // Space is play/pause wherever focus sits — a dropdown, a button, the fold — except where
  // it types a space (a text field). It used to stand down on any <select>, so after picking a
  // speed or a comp the focused picker ate every Space. preventDefault keeps a focused select
  // from opening and a focused button from clicking (see the keyup row below).
  { key:"Space", hint:"play / pause (the armed band when one is armed)", music:"too", match:e=>e.code==="Space", not:typesText, prevent:true,
    run:()=>exec("play.toggle") },
  { key:"b", hint:()=>MM.mode?"back to cutting":"music mode: move beds, set level and length", music:"too", match:e=>plain(e)&&e.key==="b", not:takesLetters,
    run:e=>{ if(!e.repeat) exec("music.mode"); } },
  { key:"u", hint:()=>(A("#musicOn").classList.contains("on")?"mute":"hear")+" the music"+(PB.rate>1?" above 1\u00d7":""), music:"too", match:e=>plain(e)&&e.key==="u", not:takesLetters,
    run:e=>{ if(!e.repeat) exec("music.toggle"); } },
  // A letter that elsewhere is the A/B preview's, over a row of the panel (widgets/preview-ab.ts); not in this mode.
  { key:"S", hint:"split the clip at the playhead", music:"only", when:()=>EDIT&&!SY.frozen, match:e=>!e.metaKey&&!e.ctrlKey&&!e.altKey&&(e.key==="s"||e.key==="S"), not:takesLetters,
    run:e=>{ if(!e.repeat) exec("music.split"); } },
  { key:"r", hint:"toggle raw-edit layers", match:e=>e.key==="r"||e.key==="R", not:takesLetters,
    run:()=>exec("layers.toggleRaw") },
  // g: cycle the spectrogram through the source lanes (off → lane 0 → lane 1 → … → off).
  // ONE lane at a time by construction — the store holds a single index, which bounds the
  // spectro tile cache and is what makes the lanes tall enough to read a frequency axis.
  { key:"g", hint:"spectrogram on the next source lane", match:e=>e.key==="g"||e.key==="G",
    not:takesLetters,
    run:()=>{ const f=sourceLane.frame(); if(f?.kind!=="lanes") return;   // no lanes on screen to show one on
      PB.spectroLane=PB.spectroLane>=f.lanes.NT-1?-1:PB.spectroLane+1; drawSrc(); } },
  { key:"F8 / ⇧F8 problem walk", match:e=>e.key==="F8", prevent:true,
    run:e=>exec(e.shiftKey?"problems.prev":"problems.next") },
  { key:"n / p", hint:"next / prev finding (also F8 / ⇧F8)", match:e=>e.key==="n"||e.key==="p", not:takesLetters,
    run:e=>exec(e.key==="n"?"problems.next":"problems.prev") },
  // what is armed, and its question (client/finding-keys.ts); a digit answers before it solos
  findingKey(FINDING_KEYS.answer), findingKey(FINDING_KEYS.solo1), findingKey(FINDING_KEYS.solo2),
  // L: toggle audition loop (only meaningful with an armed range — no match otherwise, so
  // other L uses stay possible later).
  { key:"l", hint:"loop the armed range", when:()=>!!PB.audRange, match:e=>(e.key==="l"||e.key==="L")&&!!PB.audRange, not:takesLetters,
    run:()=>exec("aud.loopToggle") },
  // x / i, f and m: always the finding armed on screen, never the panel cursor, and from the same
  // offer as its row's buttons. `s` is avoided (preview-ab's a/s/d hover listener owns it).
  findingKey(FINDING_KEYS.dismiss), findingKey(FINDING_KEYS.act), findingKey(FINDING_KEYS.silence),
  { key:"⌫", hint:"delete / silence the marquee selection", when:()=>!!(SEL.foldSel||SEL.laneSel), match:e=>(e.key==="Delete"||e.key==="Backspace")&&!!(SEL.foldSel||SEL.laneSel), not:typesText, prevent:true,
    run:()=>exec("sel.deleteOrSilence") },
  // ⌫ with no marquee removes the CLICKED clip (V.pick) — never the one playback is on.
  { key:"⌫", hint:"remove the clicked clip or space", when:()=>!!V.pick, match:e=>(e.key==="Delete"||e.key==="Backspace")&&!!V.pick, not:typesText, prevent:true,
    run:()=>{ const tauId=V.pick; V.pick=null; if(tauId) exec("edit.removeClip",{tauId}); } },
  { key:"↑ ↓", hint:"go to the previous / next cut and pick its edge", when:()=>EDIT, match:e=>EDIT&&plain(e)&&(e.key==="ArrowUp"||e.key==="ArrowDown"), not:takesArrows, prevent:true,
    run:e=>exec("edge.go",e.key==="ArrowDown"?1:-1) },
  { key:"← →", hint:"move the picked edge a word (⌥ a hair)", when:()=>!!SEL.edge&&!SY.frozen, match:e=>EDIT&&!e.metaKey&&!e.ctrlKey&&!e.shiftKey&&(e.key==="ArrowLeft"||e.key==="ArrowRight"), not:takesArrows, prevent:true,
    run:e=>exec("edge.move",{dir:e.key==="ArrowRight"?1:-1,fine:e.altKey}) },
  { key:". ,", hint:"add / take off 0.25 s of space at the picked cut", when:()=>!SY.frozen&&(!!SEL.edge||V.segs.some(s=>s.type==="silence"&&s.tauId===V.pick)), match:e=>EDIT&&plain(e)&&(e.key==="."||e.key===","), not:takesLetters,
    run:e=>exec("edge.space",e.key==="."?1:-1) },
  { key:"[  ]", hint:"trim this clip's start / end to the playhead", when:()=>EDIT&&!SY.frozen&&typeof headSpan(V.segs,PB.headC,"end")!=="string", match:e=>!e.metaKey&&!e.ctrlKey&&(e.key==="["||e.key==="]"), not:takesLetters,
    run:e=>{ if(!e.repeat) exec("edit.trimToHead",e.key==="["?"start":"end"); } },
  // The three Escape rows ARE the documented precedence: marquee → source focus → audition
  // disarm. One Esc peels one layer; row order here is that rule.
  { key:"esc", hint:"clear the marquee selection", when:()=>!!(SEL.foldSel||SEL.laneSel), match:e=>e.code==="Escape"&&!!(SEL.foldSel||SEL.laneSel), run:()=>exec("sel.clear") },
  { key:"esc", hint:"put the edge back, or let go of it", when:()=>!!SEL.edge, match:e=>e.code==="Escape"&&!!SEL.edge, run:()=>exec("edge.clear") },
  { key:"esc", hint:"deselect the clicked clip", when:()=>!!V.pick, match:e=>e.code==="Escape"&&!!V.pick, run:()=>{ V.pick=null; exec("fold.repaint"); } },
  { key:"esc", hint:"unfocus the source lane", when:()=>PB.srcFocus, match:e=>e.code==="Escape"&&PB.srcFocus, run:()=>exec("focus.comp") },
  { key:"esc", hint:"disarm the audition range", music:"too", when:()=>!!PB.audRange, match:e=>e.code==="Escape"&&!!PB.audRange, run:()=>exec("aud.disarm") },
];
// A focused button clicks on Space's KEYUP, not keydown, so preventing keydown alone still
// fired it: Space paused, then the button (say #play) clicked and started it again.
window.addEventListener("keyup",e=>{ if(e.code==="Space"&&!typesText(focusOf(e))) e.preventDefault(); });
window.addEventListener("keydown",e=>{ dispatchKey(rowsIn(KEYMAP,MM.mode),e); });

// comp picker
const pick=A("#pickComp");
function fillComps(names: string[],def: string){ pick.innerHTML=""; V.comp=def; names.forEach((name: string)=>{const o=document.createElement("option");o.value=name;o.textContent=name;if(name===def)o.selected=true;pick.appendChild(o);}); }
fillComps(COMPS,DEFAULT);
pick.onchange=()=>{ V.comp=pick.value; syncHash(); switchComp().catch(e=>{ A("#hdr").textContent="load failed: "+(e instanceof ApiError?e.status:e); }); };

// The chain link (/chain/<episode>) — the per-stage audio view, the only page this one links
// out to. The episode is the leading number in the project name ("45", "44 final",
// "ep44 ui-edit fixture" → 45/44/44), which is how every project here is named; a project
// with no number in it hides the link rather than guessing. The chain route only matches digits.
// The link is NOT gated on the chain existing: that would need a whole existence endpoint to
// hide a case the chain page already explains ("No audio chain for episode N") — better a
// reachable page that says what's missing than an invisible one that says nothing.
function syncChainLink(){
  const a=A("#chainLink") as HTMLAnchorElement|null; if(!a) return;
  const m=/\d+/.exec(V.projName||"");
  if(!m){ a.style.display="none"; return; }
  a.href=u("/chain/"+m[0]);
  a.title="audio chain for episode "+m[0]+" — every stage of the tape, time-synced (opens a new tab)";
  a.style.display="inline-block";
}
// project picker — switching reloads the project live on the server (decode can be slow on first load)
const ppick=A("#pickProject");
PROJECTS.forEach(p=>{const o=document.createElement("option");o.value=p.id;o.textContent=p.name;if(p.id===PROJECTID)o.selected=true;ppick.appendChild(o);});
ppick.onchange=()=>{ void loadProjectById(ppick.value); };
syncChainLink();   // boot: V.projName is seeded from the boot constants above
// Reflect "where I am" in the URL bar (#project=<id>&comp=<name>) so the address is always
// copy-pasteable. replaceState — no history entry spam, and it never fires hashchange.
function syncHash(){ try{ history.replaceState(null,"","#project="+encodeURIComponent(SY.page.project)+"&comp="+encodeURIComponent(V.comp)+(MM.mode?"&music=1":"")); }catch(e){} }
/** The address says whether Music mode is on; the rest of it stays. */
function markMusic(){ const was=location.hash.replace(/^#/,"").split("&").filter((p)=>p&&!p.startsWith("music="));
  try{ history.replaceState(null,"","#"+[...was,...(MM.mode?["music=1"]:[])].join("&")); }catch(e){} }
// The picker's project switch, callable — the #project= deep link routes here too.
function loadProjectById(id: string): Promise<void>{
  if(edits.waits?.down()&&id!==SY.page.project){   // the edits that wait would be waited for first
    for(const o of ppick.options) o.selected=(o.value===SY.page.project);
    showHint("no connection: another project opens when it is back",true); return Promise.resolve(); }
  ppick.disabled=true; pick.disabled=true;
  for(const o of ppick.options){ o.selected=(o.value===id); }   // deep-link entry: keep the dropdown honest
  setBusy("loading project \u2014 fetching doc + decoding audio\u2026");
  transport.pauseComp();   // pause the comp transport (media holder lives in widgets/transport.ts now)
  exec("aud.disarm");   // a project switch invalidates the armed audition range (audition-design.md)
  PB.winC0=PB.winC1=null;
  // The writes out first: the server would make them, and this page would no longer be there to hear of it.
  const was=SY.page.project;
  return once(answered).then(()=>{ dispatch({ev:"opening",project:id}); return apiPostQuery("/load",{project:id,by:PAGE_ID}); }).then(d=>{   // POST: state-swapping, not a plain read
    V.projName=d.project; V.srcNames=d.srcNames||[]; renderWarnings(d.warnings,d.notices); blockOnReturnGate(d.returnGate);   // notices are per-project too — the switched-to project has its own labelings
    const o=ppick.querySelector("option[value=\""+id+"\"]"); if(o)o.textContent=d.project;
    syncChainLink();   // the episode changed with the project
    fillComps(d.comps,d.defaultComp); V.scrollX=0; syncHash(); return fetched({ev:"opened",project:id});   // new project: fetch its /doc, then derive (A4)
  }).catch(async e=>{ if(SY.page.at==="opening"){ for(const o of ppick.options) o.selected=(o.value===was); await fetched({ev:"opened",project:was}); }
    clearBusy(); A("#hdr").textContent="load failed: "+(e instanceof ApiError?e.status:e); })
    .then(()=>{ ppick.disabled=false; pick.disabled=false; });
}

// refresh: re-fetch the edited doc + re-run lint. Retries through a server restart
// (tsx watch bounces the process on rule-code saves), so this also picks up rule edits.
A("#relintBtn").onclick=async ()=>{ if(edits.waits?.down()){ showHint("no connection: trying again"); edits.waits.poke(); return; }
  await once(answered); const b=A("#relintBtn"); b.disabled=true; b.textContent="\u21bb refreshing\u2026";
  // POST /reload re-fetches the edited doc + re-runs lint server-side; its `reload` SSE
  // poke hard-reloads every tab. If SSE is unavailable, fall back to an in-place re-derive.
  // The old 30x400ms restart-retry loop is gone: EventSource auto-reconnect + the hello
  // nonce now handle a dev-server bounce (the stale-tab reload).
  let failed="";
  try{ await apiPostQuery("/reload",{by:PAGE_ID}); }catch(e){ failed="\u26a0 refresh failed: "+(e instanceof Error?e.message:String(e)); }
  exec("aud.disarm"); await fetched({ev:"refetch"}); if(failed) A("#hdr").textContent=failed; };
document.querySelectorAll<HTMLElement>("#probtable th").forEach(th=>{ const key=th.dataset.sort; if(!key)return;
  th.onclick=()=>{ if(PR.sort.key===key)PR.sort.dir*=-1; else {PR.sort.key=key;PR.sort.dir=1;} problems.buildChips(); problems.renderProbs(); }; });   // the chips too: Done says how it is sorted
// #undoBtn/#redoBtn wiring + the boot edit-badge/depths moved into the edits controller's mount.

window.addEventListener("resize",()=>{relayout();drawSrc();placeLaneResizers();musicLane.redraw();});
const placeLaneResizers=mountLaneResizers({ PF, relayout, drawSrc, laneCount:()=>{ const f=sourceLane.frame(); return !f?1:f.kind==="lanes"?f.lanes.NT:f.NT; } });
// test hook — exposes the canvas layout so the Playwright suite can compute an edge's
// screen pixel for a real drag (read-only snapshot; harmless in normal use).
window.__fst=function(){ return {comp:V.comp, scrollX:V.scrollX, pxps:V.pxps, total:V.total, foldSel:SEL.foldSel, laneSel:SEL.laneSel, edge:SEL.edge,
  // audition-range state (additive — docs/audition-design.md): the Playwright bounded-stop
  // + re-arm specs read these alongside the frozen fields above.
  playing:sounds(PB.going,"comp"), headC:PB.headC,
  music:{mode:MM.mode, heard:{...MM.heard}, frame:musicLane.frame(), strip:musicStrip.frame(), beds:V.beds},
  // reality-playback routing (additive): which comp-audio
  // path is live; the Gate 3 specs assert client-path playback + fallback routing on it.
  reality:transport.realityState(),
  aud:{range:PB.audRange, core:PB.audCoreC, stopAtC:PB.stopAtC, stoppedAtEnd:PB.stoppedAtEnd, loop:PB.audLoop,
    source:PB.audSource, hasFinding:!!PB.audFinding,
    // the armed finding's identity (the /ignore key) — the triage-hotkey test unignores
    // through the API with exactly these fields to leave the fixture unchanged
    finding:PB.audFinding?{rule:PB.audFinding.rule,speaker:PB.audFinding.speaker,
      srcStart:PB.audFinding.srcStart,srcEnd:PB.audFinding.srcEnd,
      text:PB.audFinding.text||PB.audFinding.message}:null},
  segs:V.segs.map(function(s: { type: string } & Partial<Omit<KeptSegment,"type"|"playable">>,i){ return {type:s.type,tauId:s.tauId,sourceStart:s.sourceStart,sourceEnd:s.sourceEnd,
    outStart:s.outStart,outEnd:s.outEnd,x:V.layout[i]?V.layout[i].x:0,w:V.layout[i]?V.layout[i].w:0}; }) }; };
// Preview-mixer debug hook (S4 smoke / manual A/B): find the Nth previewable redact row and
// play variant `variant` (0=no-op, 1=redact this, 2=other). Returns a small descriptor. Writes
// nothing. e.g. window.__previewAB(0,1) auditions the first redact row's redact-this variant.
window.__previewAB=function(rowIdx,variant){
  const rows=(PR.rows||[]).filter(preview.pvPreviewable); const i=rows[rowIdx||0];
  if(!i) return {ok:false, reason:"no previewable redact row", count:rows.length};
  const vs=preview.pvVariants(i); const v=vs[Math.min(variant||0, vs.length-1)];
  preview.pvPlay(i, v);
  return {ok:true, rule:i.rule, speaker:preview.pvPrimarySpeaker(i), variant:v.label, variants:vs.length, lane:preview.pvLaneForSpeaker(preview.pvPrimarySpeaker(i))};
};
// source-lane geometry + legal clip spans, for the per-track edge-drag test
window.__src=function(){ const c=A("#src"); const r=c.getBoundingClientRect(), f=sourceLane.frame();
  return {w0:IX.srcW0,w1:IX.srcW1,words:f?.kind==="lanes"?f.words?.lanes??null:null,lanes:f?.kind==="lanes"?{...f.lanes,silencePv:f.selection?.silences}:null,sel:V.sel,rect:{left:r.left,top:r.top,width:r.width,height:r.height}}; };
// test hook: focus + pan the source window onto time t at a given zoom (clip edges are
// sparse, so the edge-drag test needs to navigate to one). Mirrors focusSrc + wheel-pan.
window.__srcFocusAt=function(t,px){ PB.srcFocus=true; A("#src").classList.add("focused");
  if(px) PB.srcPxps=px; PB.srcCenter=asSeq(Math.max(0,t)); PB.srcHead=asSeq(Math.max(0,t)); drawSrc();
  return {w0:IX.srcW0,w1:IX.srcW1}; };
// deep link: #project=<id>&comp=<name>&t=<comp-seconds> selects the project + comp and drops
// the playhead there, centered. Re-applied on hashchange so a links list can retarget a
// running viewer. Comp validity reads the LIVE dropdown (pick.options, refilled by fillComps
// on every project switch) — the boot COMPS constant goes stale after a /load.
function applyHash(){ const h=new URLSearchParams(location.hash.replace(/^#/,""));
  const hp=h.get("project"), hc=h.get("comp"), ht=asComp(parseFloat(h.get("t")||"")), hq=h.get("q"), hm=h.get("music");
  // &q=<set>: open the problems panel on that question set (once its /lint has landed)
  const showQ=()=>{ if(hq==null) return; let n=0; const tryQ=()=>{ if(store.state.problems.questionSets.length||++n>40){ exec("problems.showQuestions",hq); return; } setTimeout(tryQ,250); }; tryQ(); };
  // &music=1: in Music mode. An address that says nothing of it leaves the mode as it is.
  const inMode=()=>{ if(hm!==null&&(hm==="1")!==MM.mode) exec("music.mode"); else markMusic(); };
  const go=()=>{ seek(); inMode(); };
  const seek=()=>{ showQ(); if(isNaN(ht)) return;
    exec("aud.disarm");   // a deep-link retarget is a manual seek — a stale armed range must not survive it
    transport.pauseComp();   // what plays carries the playhead on with it, and the seek would last one frame
    for(let i=0;i<V.segs.length;i++){ const s=V.segs[i];
      if(s.playable&&ht>=s.outStart&&ht<s.outEnd){ V.sel=i; break; } }
    PB.headC=ht; relayout(); V.scrollX=Math.max(0,compToX(ht)-A("#fold").getBoundingClientRect().width/2);
    clampScroll(); draw(); drawSrc(); };
  const hasComp=(n: string)=>{ for(const o of pick.options){ if(o.value===n) return true; } return false; };
  const applyComp=()=>{
    if(hc&&hc!==V.comp&&hasComp(hc)){ V.comp=hc;
      for(const o of pick.options){ o.selected=(o.value===hc); }
      return switchComp().then(go); }
    return Promise.resolve().then(go); };
  if(hp&&hp!==SY.page.project&&PROJECTS.some(p=>p.id===hp)){ const asked=location.hash;
    // the load writes its own default comp in the address: put back the link, which says the comp (and time) to be shown
    return loadProjectById(hp).then(()=>{ if(SY.page.project===hp&&(!hc||hasComp(hc))) history.replaceState(null,"",asked); return applyComp(); }); }
  if(hp&&hp!==SY.page.project) showHint("the link's project is not in this editor's list yet: reload the page in a minute",true);
  return applyComp(); }
window.addEventListener("hashchange",()=>{ applyHash().catch(e=>{ A("#hdr").textContent="load failed: "+(e instanceof ApiError?e.status:e); }); });
// ── /events ─────────────────────────────────────────────────────────
// What the page does with each event of the stream (client/api.ts `listen`: every one has its line). What
// they say of the head goes to the sync state (docs/editor-sync.md), which works out what it means;
// EventSource reconnects by itself, and `hello` then says where the head is, whatever was missed.
/** The head is there now. A server started before heads named their project means the one open here. */
function heard(d: HeadRef, origin: Origin, audio: boolean, changed?: string){
  dispatch({ev:"head",head:{projectId:d.projectId||SY.page.project,seq:d.seq,hash:d.hash},origin,audio,changed}); }
const RELOAD_QUIET_MS=120_000;
/** This page is on its way out: the one loaded in its place is who goes anywhere. */
let leaving=false;
const onEvent: SseHandlers = {
  hello(d){
    // Another process: the page and it may not speak alike any more.
    if(SY.serverSession!==null&&d.serverSession!==SY.serverSession){ leaving=true; reloadPage(); return; }
    SY.serverSession=d.serverSession;
    setEditDepths({...d.stackDepths,avail:d.avail}); setHealth(d.health);
    renderStale(d.stale);   // a page that connected AFTER the change missed the one-shot poke
    heard(d,"server",true); edits.waits?.connected(d.health); },
  applied(d){ setEditDepths(d.stackDepths); heard(d,"server",changesAudio(d.op)); },
  // its own event: it is known only once the write's History row is there, after `applied`
  avail(d){ setEditDepths({avail:d}); },
  settled(d){ if(d.ids) edits.waits?.saved(d.ids); },   // the view has it already; a save that fails is persist-failed
  "persist-failed"(d){
    setEditDepths({undo:0,avail:d.avail});
    heard(d,"server",true);
    edits.waits?.notSaved(d.error||"the save to Descript failed");
    showHint(d.error||"save to Descript failed — timeline reverted",true,d.why); },
  // The write landed in the document but its History row did not: ⌘Z and ↩ cannot reach it. A sticky
  // line; the fix is human.
  "record-failed"(d){ showHint("⚠ "+(d.op||"edit")+" applied but was NOT recorded in History — it cannot be undone"+(d.error?" ("+d.error+")":""),true); },
  "lint-ready"(){ problems.loadLint(); },
  // A cli//lib/ source file changed on disk: the process has to restart for it, and unlike `tsx watch` it
  // will not do that mid-edit. The banner leaves it to whoever is editing.
  "server-stale"(d){ renderStale(d); },
  restarting(d){ renderStale({restarting:true,inflight:d.inflight}); },
  // A client/ source file changed: reloading IS deploying. Never out from under someone who is working: a
  // reload costs the selection, scroll, armed range and cursor, and none of it is in the hash. An idle tab
  // reloads; one touched in the last two minutes offers it. Writes out are answered first.
  "client-changed"(){
    const go=function(){ if(edits.waits) reloadPage(); else void once(answered).then(()=>{ location.reload(); }); };
    if(Date.now()-lastInteractionAt<RELOAD_QUIET_MS) renderClientStale(go); else go(); },
  // This page's own load is told to it too, and may come with merge warnings: it is already on it.
  "head-moved"(d){ heard(d,d.by===PAGE_ID?"me":d.source==="external"?"descript":"server",true,d.changed); },
  health(d){ setHealth(d); },
  // The deep link, from outside: the same address, applied the same way, so a reload comes back here too.
  goto(d){
    if(leaving) return;
    const said=(ok?: "1")=>{ apiPostQuery("/goto/followed",{id:d.id,ok}).catch(()=>{}); };
    if(d.projectId!==SY.page.project){ said(); return; }
    history.replaceState(null,"",gotoHash(d));
    applyHash().then(()=>{ said(V.comp===d.comp?"1":undefined); },(e: unknown)=>{ said(); A("#hdr").textContent="load failed: "+(e instanceof ApiError?e.status:String(e)); }); },
  reload(){ reloadPage(); },
};
/** What a page that has to be loaded again says, and the ways out of it: no ✕, no click-through, no Escape,
 *  because everything behind it works on a document that is not the one being edited. Amber, not red. */
function blockPage(p: Page){
  const id="foreignhead", up=A("#"+id);
  if(p.at!=="forked"&&p.at!=="elsewhere"){ if(up) up.remove(); return; }
  if(up) return;
  const say=(t: string, dim=false)=>'<p style="margin:0 0 10px'+(dim?";opacity:.8":"")+'">'+t+'</p>';
  const [title,body,ways]: [string,string,[string,()=>unknown][]]=p.at==="forked" ? ["This project changed in Descript",
      say("Someone else committed to this project — the Descript app, or a <code>descript edit</code> run. What you are looking at is now a fork of the live document, so "
        +"editing further would compute changes against a base the server has moved past.")
      +(p.changed==="tracks-or-sequence"?say("<b>What changed: the tracks or the sequence.</b> The app re-rolls the sequence text from the tracks; on reload the return gate resets it to ours (History rows) if so.")
        :p.changed==="compositions-only"?say("<b>What changed: compositions only.</b> The tracks and the sequence are as they were.")
        :p.changed==="unknown"?say("What changed could not be read from the log.",true):"")
      +say((edits.waits?"Edits of yours that wait are kept, and go in after it. ":"Any unconfirmed edit of yours was not saved. ")+"Reload to pick up the current document.",true),
      // The SERVER has to fetch the live head: reloading only the page shows the old document again, with
      // the server's divergence flag set so that it never warns a second time.
      [["Reload",()=>fetch(apiUrl("/reload",{by:PAGE_ID}),{method:"POST"}).then(()=>{ location.reload(); },()=>{ location.reload(); })]]]
    : ["Another project is open in the editor",
      say("Another tab, or a tool, opened a different project, and the editor works on one at a time. What you see here is "+escapeHtml(V.projName)+", as it was."),
      [["Open "+escapeHtml(V.projName)+" again",()=>loadProjectById(p.project)],["Go to the other project",()=>{ history.replaceState(null,"",location.pathname+location.search); location.reload(); }]]];
  const o=document.createElement("div"); o.id=id;
  o.setAttribute("style","position:fixed;inset:0;z-index:9998;background:rgba(8,10,14,.86);"
    +"display:flex;align-items:center;justify-content:center;font:13px/1.5 system-ui,sans-serif");
  o.innerHTML='<div style="max-width:520px;background:#12161e;border:1px solid #d08b2c;'
    +'border-radius:9px;padding:20px 22px;color:#e6e8ec;box-shadow:0 10px 40px rgba(0,0,0,.6)">'
    +'<div style="font-weight:600;margin-bottom:8px;color:#f0b357">⚠ '+title+'</div>'+body
    +ways.map(([name],i)=>'<button data-way="'+i+'" style="background:#d08b2c;color:#12161e;border:0;border-radius:6px;'
      +'padding:8px 16px;margin:4px 8px 0 0;font-weight:600;cursor:pointer">'+name+'</button>').join("")+'</div>';
  document.body.appendChild(o);
  o.querySelectorAll("button").forEach((b,i)=>{ b.onclick=()=>{ b.textContent="Loading…"; o.querySelectorAll("button").forEach(x=>{ x.disabled=true; }); void ways[i][1](); }; });
}
function neverLoaded(error: string){ clearBusy(); A("#hdr").textContent="doc load failed: "+error; }
/** The browser connects again by itself, but not when something before the server answered for it (502). */
const EVENTS_AGAIN_MS=5_000;
function hearEvents(){
  const es=new EventSource(u("/events"));
  listen(es,onEvent);
  es.onerror=()=>{ edits.waits?.cut(); if(es.readyState===EventSource.CLOSED) setTimeout(hearEvents,EVENTS_AGAIN_MS); }; }
try{ hearEvents(); }catch(_){}   // no EventSource (old browser): the ↻ button is what there is
window.addEventListener("offline",()=>{ edits.waits?.cut(); });
window.addEventListener("online",()=>{ edits.waits?.poke(); });
// The page itself, for when it is opened with no server (client/page-worker.ts): https or localhost only.
if("serviceWorker" in navigator){ const at=u("/page-worker.js"), sw=navigator.serviceWorker;
  if(BOOT.offlineEdits){ if(BOOT.serverSession) SY.serverSession=BOOT.serverSession;   // a kept page knows which server it is of
    const keepPage=()=>sw.register(at).then(()=>sw.ready).then(()=>caches.open("fst-page")).then(async(c)=>{ if((await c.keys()).length<2) await c.addAll([u("/"),u("/app.js")]); }).catch((e: unknown)=>{ console.log("[offline] the page is not kept: "+String(e)); });
    void keepPage(); window.addEventListener("online",()=>{ void keepPage(); }); }   // again when the line went before both were kept
  else void sw.getRegistrations().then((all)=>{ for(const r of all) if(r.active?.scriptURL.endsWith(at)) void r.unregister(); }); }
// Boot: fetch the whole doc once (A2), then derive the first view locally. Everything downstream (loadSegs,
// applyHash) renders from the client-held doc.
void fetched({ev:"opened",project:PROJECTID}).then(async(ok)=>{ if(!ok&&!V.segs.length) return; if(location.hash) await applyHash(); else syncHash(); backToPlace(); });
// ── where the playhead was (client/place.ts) ──
// Loaded again, the page goes back to where it was: also from an address with a time in it, which said where to
// go the first time. Opened from a link with a time, it goes to that. Kept as it moves, once it is back there.
let placeOf: string|null=null, placeT=0;
const hereNow=()=>SY.page.project+"|"+V.comp;
function backToPlace(){
  const again=(performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming|undefined)?.type==="reload";
  const t=again||PB.headC===0?lastPlace(localStorage,SY.page.project,V.comp,V.total):null;
  if(t!==null&&!PB.going) jumpTo(asComp(t));
  placeOf=hereNow(); placeT=PB.headC; }
function keepHere(){ if(placeOf===null) return;
  if(placeOf===hereNow()&&placeT===PB.headC) return;   // only what moved: another tab on this project may have
  placeOf=hereNow(); placeT=PB.headC;
  keepPlace(localStorage,SY.page.project,V.comp,PB.headC,Date.now()); }
setInterval(keepHere,1000);
window.addEventListener("pagehide",keepHere);
