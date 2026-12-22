// client/main.ts — the FST editor's BOOT + REGISTRY module.
// Originally auto-extracted VERBATIM from cli/fst-html.ts's inline <script> (the nine injected
// constants are read from window.__FST_BOOT — see client/boot.d.ts); stages 1-6 then split each UI
// feature into widgets/ + edits-controller.ts behind the registry.ts command table. What remains here
// is glue: loadDoc/loadSegs/switchComp, the SSE sync plane, the store-slice aliases, renderWarnings,
// the sidebar/layers plumbing, the widget construction + WIDGETS registration array + REG_CTX + the
// fold forwarders, the pickers, the frozen Playwright test hooks (__fst/__src/__previewAB/__srcFocusAt),
// applyHash, and boot. Pure DOM-free helpers moved to util.ts (a leaf the widgets import directly).
// This module is in the STRICT tsconfig program (client/tsconfig.check.json), with honest param
// annotations, `A(q):any` DOM lookups, and non-null narrowings the callers guarantee.
//
// Chunk 1 (migration-research/12 A2): the client now holds the whole doc and derives the
// view locally instead of fetching /segments. resolveProject + deriveView run off the
// shared lib/ engine (crypto-shimmed browser-clean); the store holds the doc plane.
import { resolveProject } from "../lib/doc-helpers.js";
import { twinGroups } from "../lib/sequence-twins.js";
import { deriveView, type DerivedView } from "./derive.js";
import { store } from "./store.js";
import { asComp, asSeq } from "./time.js";
// The optimistic apply engine (./apply.js) + the shared edit builders (../lib/fst/edits.js) are
// used only by the edits family, which moved into client/edits-controller.ts — main.ts
// no longer imports either.
// The tile FETCH/PAINT/bucket helpers (enqueueFetch/TILE_SEC/zoomBucket/tileBins/tileKey/get*/put*/
// nearestTile) moved into widgets/fold.ts with the tile pipeline. main.ts keeps only what
// loadSegs / the SSE reconcile still touch: peaksInvalidate + resetInflight + clearFetchQueue
// (clearFetchQueue is imported in BOTH — loadSegs here, relayout in fold).
import { clearFetchQueue, resetInflight, invalidate as peaksInvalidate } from "./peaks.js";
import { register, exec, type Widget, type Ctx } from "./registry.js";
// widgets/problems.ts owns the Problems panel (PR slice + PROBNAV + the tombstone row). main.ts
// drives it through the returned methods (loadLint/renderProbs/buildChips) and registers the
// edit.*/fold.showRange command stubs the widget calls back through. isRedact/probKey are the
// two pure classifiers the preview widget still needs — imported here and passed into its deps
// (a widget never imports another widget).
import { createProblems, isRedact, probKey } from "./widgets/problems.js";
// widgets/preview-ab.ts owns the PREVIEW_MIX A/B redact-audition mixer (the pv holder + the a/s/d
// keyboard). It REGISTERS the preview.addABButton command itself; main.ts calls pvRecheckHint from
// the optimistic-confirm path and delegates the __previewAB test hook to its exported methods.
import { createPreviewAB } from "./widgets/preview-ab.js";
// widgets/transport.ts owns the PB slice + the `media` holder (both transports' playback/window/
// follow/rate state). It REGISTERS play.toggle/focus.source/focus.comp/goto and starts the
// rAF tick loop at mount. main.ts drives it through the returned methods (dropAudioWindows/startAt/
// audition/focusSrc/unfocusSrc/srcStartAt/followTopFromSrc/updateStatus + the resetSrcPanel/pauseComp
// helpers for the two inline media-touching sequences that stay in loadSegs / the project picker).
import { createTransport } from "./widgets/transport.js";
// widgets/source-lane.ts owns the source panel's GEOMETRY + GESTURES + PAINTING: the `ux`
// holder (per-frame lane cache), srcWindow, drawSrc, the #src canvas handlers (wired at mount), and
// the per-track redact edge-drag family. main.ts keeps a forwarding drawSrc() (below) that every
// existing caller + REG_CTX still targets, exposes ux.laneInfo through sourceLane.laneInfo() to the
// __src hook / updateSelBar / doSilenceSel, and registers the edit.redactTrack/edit.restoreTrack
// commands the widget's edge-drag commit dispatches through. Its main-resident needs (transport fns,
// fold geometry + shared canvas helpers, marquee handlers, paint consts) ride in on the deps below.
import { createSourceLane } from "./widgets/source-lane.js";
// widgets/fold.ts owns the top (composition) fold lane end-to-end (the last canvas): the
// geometry/layout/camera, the tile pipeline, the painter + label family, zoom, nav, the trim edge-
// drag, the marquee, drawEditOverlay, and the #fold event handlers. It exports the fold fns the rest
// of the app pokes (draw/scheduleDraw/relayout/compToX/…); main.ts wires them to callers via hoisted
// forwarders (below). It registers fold.showRange (was main.ts's stub) + sel.clear itself.
import { createFold } from "./widgets/fold.js";
import { mountLaneResizers } from "./widgets/lane-resize.js";
// edits-controller.ts owns the whole edit surface: the optimistic-write driver + the
// do-family + editMsg/setEditDepths/setHealth/autoRefresh/dropOptimismAndResync + tripwireBanner +
// queueRow + reseatAtSeam + __optimisticStats. It is NOT a widget (no canvas — only its own status
// chrome: #hint, #editbadge, the #undo/#redoBtn labels), but it registers ALL edit.* commands +
// sel.deleteOrSilence and wires the undo/redo buttons at mount. main.ts drives it through the
// returned methods (the SSE handlers call setEditDepths/setHealth/editMsg/autoRefresh/
// dropOptimismAndResync; queueRow rides into problems; editMsg into preview; window.__optimisticStats
// is assigned here off its exported stats object). Created as `edits` in boot below.
import { createEditsController } from "./edits-controller.js";
// The composition-by-name matcher is shared with fst-serve (server) — one copy in lib/pick-comp.ts.
import { pickCompByName } from "../lib/pick-comp.js";
import { A } from "./dom.js";
import { bootMark } from "./util.js";
import { readCachedDoc, writeCachedDoc, touchCachedDoc, whenIdle, docCacheStats, UNREADABLE } from "./doc-cache.js";
import { u } from "./mount.js";
import { apiGet, apiPostQuery, apiUrl, ApiError, sseData } from "./api.js";
import type { DescriptDocument, ResolvedComposition } from "../lib/types.js";
import type { BannerNote, RouteResponse } from "../lib/fst/routes.js";
import { isWriteOf } from "../lib/fst/write-request.js";
// GET /doc (whole doc + seq + hash, gzip auto-gunzipped), resolveProject, stash into the
// store's doc plane. `?comp=` makes the server source that comp's standalone refs (A7/R1) so
// /peaks//audio//audition work. Returns the payload (doc always filled) for callers that want
// seq/hash. The browser doc cache (client/doc-cache.ts) rides along: the cached copy's hash goes
// up as `have`, and when the server answers "that is my head" the doc comes from IndexedDB
// instead of the wire. seq/hash always come from the server, never from the cache.
/** `from`: where the bytes came from; `rewrite`: the cache vouched for bytes it could not read. */
type DocReply = RouteResponse<"/doc"> & { doc: DescriptDocument; from: "network" | "cache"; rewrite?: boolean };
function fetchDoc(): Promise<DocReply> {
  const pid=curProjectId, cached=readCachedDoc(pid);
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
function loadDoc(): Promise<DocReply> {
  bootMark("doc-start");
  return fetchDoc()
    .then((dd) => {
      bootMark("doc-json");
      // Over sequence twins the server names the sequence this comp plays: resolve within it,
      // as the server does, so the lanes, words and local edits are that twin's alone.
      const rp = resolveProject(dd.doc, dd.scope ? { scope: dd.scope } : undefined);
      bootMark("doc-resolved");
      // over twins the banner's notices and the return gate are the open sequence's own
      if (dd.notices !== undefined) { renderWarnings(shownWarnings, dd.notices); blockOnReturnGate(dd.returnGate ?? null); }
      store.update("doc", (s) => {
        s.raw = dd.doc;
        s.resolved = rp;
        s.seq = dd.seq;
        s.hash = dd.hash;
      });
      store.update("session", (s) => {
        s.projectId = curProjectId;
        s.comp = V.comp;
        s.allowWrite = ALLOWWRITE;
      });
      // A downloaded doc goes into the cache once the tab is idle — only if it is STILL the
      // doc on screen then (no edit or refresh has replaced it), so the stored bytes always
      // match the hash they are filed under.
      if (dd.from === "network") {
        const doc = dd.doc, hash = dd.hash, pid = dd.projectId ?? curProjectId, rewrite = dd.rewrite === true;
        whenIdle(() => { void writeCachedDoc(pid, hash, doc,
          () => store.state.doc.raw === doc && store.state.doc.hash === hash && !store.state.sync.pending, { rewrite }); });
      }
      return dd;
    });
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
  for(const t of (rc.taus||[])){ const rid=t.audioSegment&&t.audioSegment.mediaRefId;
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
  if(rp&&rp.doc&&twinGroups(rp.doc).length>0) return loadDoc().then(()=>loadSegs());
  if(rc&&compNeedsSourcing(rc)) return loadDoc().then(()=>loadSegs());
  return loadSegs();
}
window.addEventListener("error",e=>{ const h=A("#hint"); if(h){ h.style.color="#ff6b6b"; h.textContent="JS error: "+(e.message||e.error)+" @"+(e.lineno||"?"); } });
window.addEventListener("unhandledrejection",e=>{ const h=A("#hint"); if(h){ h.style.color="#ff6b6b"; h.textContent="promise: "+(e.reason&&e.reason.message||e.reason); } });
const BOOT=window.__FST_BOOT;
const SY=store.state.sync;   // SYNC-family module globals (edit depths, audio-stale, freeze causes, refresh coalescing, peak-invalidate) live in store.state.sync; mutated in place — the imperative coordination path, no subscribers
const PB=store.state.playback;   // PLAYBACK-family module globals (comp + source transports: playhead/windows/follow/rate, source focus/pan/zoom) live in store.state.playback; mutated in place — same imperative path, no subscribers. Its time fields carry the time.ts brands (headC/winC0/winC1 = CompT; srcCenter/srcHead/srcWinS0/srcWinS1 = SeqT); DOM/resource handles (Audio elements + object URLs) stay OUT of the store in `media` below so the store stays JSON-ish.
const V=store.state.view;   // VIEW-family module globals (the rendered composition + its derived geometry: comp/threshold/zoom/scroll/totals, project + source names, the derived segs/layout/selection index, the word + ref-clip overlays, and the last-view signature) live in store.state.view; mutated in place — the imperative render path, no subscribers. V.total is branded CompT (its one write asserts via asComp; the rest are plain). DOM handles (canvas ctx, table rows) stay OUT of the store. srcNames is reassigned by the /load handler.
const PR=store.state.problems;   // PROBLEMS-family module globals (authoritative lint rows + filter/sort/cursor state: rows/ignored/sort/view/tier/typeSel/probIdx/curSel/probSrcRange/pendingCleared) live in store.state.problems; mutated in place — the imperative path, no subscribers. probSrcRange is branded [SeqT,SeqT] (asSeq at the fresh-literal write sites); the fold-lane range concept is PB.audRange (docs/audition-design.md). The DOM render artifacts (PROBNAV row->tr map, the tombstone row) stay OUT of the store as module lets. All defaults match initialState() verbatim, so no boot seeding.
const PF=store.state.prefs;   // PREFS-family module globals (display preferences: layerOn = per-(lane,kind) overlay toggles persisted as fstLayers; vocab = the /vocab label kinds; rms = waveform shape) live in store.state.prefs; mutated in place — the imperative path, no subscribers. All plain data (JSON-ish); layerOn is seeded from localStorage below, vocab from /vocab.
const IX=store.state.interaction;   // INTERACTION-family module globals (transient pointer gestures + their guards: the fold-lane trim drag, edge/marquee hovers, marquee drag, source-lane edge drag, click-swallow guards, the rAF draw-pending flag, and the source lane's on-screen window srcW0/srcW1) live in store.state.interaction; mutated in place — no subscribers. All plain + serializable (so __state() shows the live gesture). The per-frame lane cache (ux.laneInfo) and the preview-audio handles (pv.*) stay OUT of the store as module holders (the remove-arm timer moved into widgets/problems.ts). Time-ish fields (drag.previewSrc, selDrag.anchor, srcEdge.cut/pos, srcW0/srcW1) are kept plain — branded only where they enter SEL/PB/an edit.
const SEL=store.state.selection;   // SELECTION-family module globals (marquee selections: foldSel = comp-clock {t0,t1}; laneSel = sequence-clock {lane,name,ref,s0,s1} — name/ref frozen at creation so a reseat can't silence the wrong track) live in store.state.selection; mutated in place — the imperative path, no subscribers. foldSel.t0/t1 are branded CompT, laneSel.s0/s1 SeqT (asComp/asSeq at the fresh-literal write sites). Defaults (null/null) match initialState(). __fst() reads SEL.foldSel/SEL.laneSel — hook shape unchanged.
const PROJECT=BOOT.project, COMPS=BOOT.comps, DEFAULT=BOOT.defaultComp, PROJECTS=BOOT.projects, PROJECTID=BOOT.projectId;
// The CURRENTLY loaded project id. Boots at PROJECTID but the project picker swaps projects live
// (POST /load, no reload), so this is the live truth — loadDoc stamps it into the session slice and
// the Problems fixture-locator reads it through a getter, both instead of the frozen boot const.
let curProjectId=PROJECTID;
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
let shownWarnings: Pick<BannerNote,"message">[] = [];
function renderWarnings(list: Pick<BannerNote,"message">[] | null | undefined, notes?: BannerNote[] | null){ const el=A("#mergewarn"); if(!el)return;
  const warns=list||[], notices=notes!==undefined?(notes||[]):NOTICES;
  shownWarnings=warns;
  if(!warns.length && !notices.length){ el.classList.remove("on"); el.innerHTML=""; return; }
  const esc=(s: unknown)=>String(s).replace(/[<>&]/g,c=>(({"<":"&lt;",">":"&gt;","&":"&amp;"} as Record<string,string>)[c]));
  const row=(w: Pick<BannerNote,"message">)=>"<div><span class=\"wglyph\">\u26a0</span>"+esc(w.message??w)+"</div>";
  el.innerHTML=warns.map(row).join("")+notices.map(row).join("")
    +(warns.length?"<div><button id=\"ackmerges\">\u2713 verified \u2014 dismiss</button></div>":"");
  el.classList.add("on");
  const b=A("#ackmerges");
  if(b) b.onclick=async()=>{ await fetch(apiUrl("/ack-merges"),{method:"POST"}); renderWarnings([],notices); };
}
renderWarnings(WARNINGS,NOTICES);
// The return gate (lib/episode/return-gate.ts) stopped this project on load: the stored sequence
// text is not our roll-up of the tracks and the log does not say the Descript app did it. The
// server refuses every write; this says why and where, and blocks like the foreign-head modal.
// Amber + glyph, never red (colorblind-safe). Reload re-runs the gate against the live head.
function blockOnReturnGate(g: { action: "stop" | "alarm"; message: string } | null | undefined){
  const old=document.getElementById("returngate"); if(old) old.remove();
  if(!g) return;
  const esc=(x: string)=>x.replace(/[<>&]/g,c=>(({"<":"&lt;",">":"&gt;","&":"&amp;"} as Record<string,string>)[c]));
  const [head,...lines]=g.message.split("\n");
  const o=document.createElement("div"); o.id="returngate";
  o.setAttribute("style","position:fixed;inset:0;z-index:9997;background:rgba(8,10,14,.86);"
    +"display:flex;align-items:center;justify-content:center;font:13px/1.5 system-ui,sans-serif");
  o.innerHTML='<div style="max-width:760px;background:#12161e;border:1px solid #d08b2c;'
    +'border-radius:9px;padding:20px 22px;color:#e6e8ec;box-shadow:0 10px 40px rgba(0,0,0,.6)">'
    +'<div style="font-weight:600;margin-bottom:8px;color:#f0b357">\u26a0 '+(g.action==="alarm"?"The sequence text is not ours: a bug in our tools":"The sequence text is not ours, and the log cannot say why")+'</div>'
    +'<p style="margin:0 0 10px">'+esc(head)+'</p>'
    +(lines.length?'<pre style="margin:0 0 14px;max-height:40vh;overflow:auto;white-space:pre-wrap;font:12px/1.4 ui-monospace,monospace;opacity:.9">'+esc(lines.join("\n"))+'</pre>':'')
    +'<p style="margin:0 0 14px;opacity:.8">Edits are refused. <code>descript check</code> shows the same; the docs (fix-runs, document-format) say what to do.</p>'
    +'<button id="rgreload" style="background:#d08b2c;color:#12161e;border:0;border-radius:6px;'
    +'padding:8px 16px;font-weight:600;cursor:pointer">Reload</button></div>';
  document.body.appendChild(o);
  const b=document.getElementById("rgreload");
  if(b) b.addEventListener("click",function(){ b.textContent="Reloading\u2026"; b.setAttribute("disabled","");
    fetch(apiUrl("/reload"),{method:"POST"}).then(function(){ location.reload(); },function(){ location.reload(); }); });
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
    +(files?" ("+String(files).replace(/[<>&]/g,"")+")":"")+" — this server is running <b>stale code</b>."
    +" Your edits are safe; it restarts itself after ~3 min of no activity here."
    +" <button id=\"stalego\" style=\"margin-left:8px\">restart now</button>"
    +" <span style=\"opacity:.7\">or <code>POST /restart</code></span></div>";
  const b=A("#stalego");
  if(b) b.onclick=async()=>{ b.disabled=true; b.textContent="restarting…";
    try{ await fetch(apiUrl("/restart",{by:"banner"}),{method:"POST"}); }catch(_){ /* the exit can race the reply */ } }; }
/** "A new client build is ready" — the client-side twin of the server-stale banner, shown
 *  instead of reloading a tab someone is working in. Its own element so it can't clobber (or
 *  be clobbered by) the server-stale banner; both can be up at once and mean different things. */
function renderClientStale(go: () => void){ let el=A("#clientstale");
  if(el) return;   // already offered — one banner, and the newest bundle is what a reload gets anyway
  el=document.createElement("div"); el.id="clientstale";
  el.style.cssText="flex:0 0 auto;padding:9px 14px;background:#16202b;border-bottom:1px solid #2f5d7a;border-left:4px solid #4ea3d8;color:#cfe6f5;font-size:12px";
  const mw=A("#mergewarn"); if(mw&&mw.parentNode) mw.parentNode.insertBefore(el,mw); else document.body.insertBefore(el,document.body.firstChild);
  el.innerHTML="<div><span style=\"font-weight:700;margin-right:7px\">⟳</span>a newer FST client is available"
    +" — reloading loses your selection and position, so it is your call."
    +" <button id=\"clientgo\" style=\"margin-left:8px\">reload now</button>"
    +" <button id=\"clientlater\" style=\"margin-left:6px\">later</button></div>";
  const b=A("#clientgo"); if(b) b.onclick=()=>{ (b as HTMLButtonElement).disabled=true; b.textContent="reloading…"; go(); };
  const l=A("#clientlater"); if(l) l.onclick=()=>{ el!.remove(); };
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
setInterval(()=>{ if(PB.playing||PB.srcPlaying){ lastActivityPing=0; pingActivity(); } },ACTIVITY_PING_MS);
const DPR=2;// FOLDH/RB/MARK_* moved into widgets/fold.ts; DPR is shared with source-lane.
const COL={keep:"#3b7fe0",cut:"#33363e",silence:"#d99a4e"};
const TRACKCOLS=["#7c5cff","#e0913b","#3bd07f","#d04ec0"];   // one bright colour per source track
const TRACKDIM =["#6450c8","#b0742f","#34a868","#aa3f9c"];   // context variant per track (brightened)
// TRACKRGB + blendCol (the fold blend-wave palette) moved into widgets/fold.ts — only the
// tile pipeline's drawWaveBlendSlice used them; TRACKCOLS rides in to fold as a dep to rebuild them.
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
  {id:"f_wordlines",lane:"fold",label:"0 \u00b7 raw bound",def:0,sw:"rgba(255,255,255,0.5)",desc:"the RAW alignment edge (transcript word start), what comes IN"},
  {id:"f_raw",     lane:"fold",label:"raw clip edge",    def:0,sw:"#ff5cf0",desc:"each CLIP's pre-snap edge (first/last word's raw edge) + the band snap/carry moved it"},
  {id:"s_words",   lane:"src", label:"words",            def:1,sw:"#aeb6c4",desc:"transcript word text on each track, incl. cut material (raw alignment start)"},
  {id:"s_wordlines",lane:"src",label:"0 \u00b7 raw bound",def:0,sw:"rgba(190,208,235,0.7)",desc:"the RAW alignment edge (transcript word start) per track, what comes IN"},
  {id:"s_raw",     lane:"src", label:"raw clip edge",    def:0,sw:"#ff5cf0",desc:"each CLIP's pre-snap edge (raw alignment word edges) + the band snap/carry moved it"},
  {id:"s_free",    lane:"src", label:"edge freedom",     def:0,sw:"#3b7fe0",desc:"word edges by FREEDOM (tile.py v5): solid BLUE = dips to the noise floor (free \u2014 a real pause, removable cleanly), dashed ORANGE = embedded in continuous speech. A word free on BOTH sides gets a blue underlay. Hover-zoom to see the per-edge dB above floor."},
];
// layerOn retired into PF.layerOn (store.state.prefs; initialState seeds {}), seeded here from fstLayers.
try{ const sv=JSON.parse(localStorage.getItem("fstLayers")||"{}"); LAYERS.forEach(l=>PF.layerOn[l.id]=(l.id in sv)?!!sv[l.id]:!!l.def); }
catch(e){ LAYERS.forEach(l=>PF.layerOn[l.id]=!!l.def); }
function saveLayers(){ try{ localStorage.setItem("fstLayers",JSON.stringify(PF.layerOn)); }catch(e){} }
function LON(id: string){ return !!PF.layerOn[id]; }   // layer on?

// ── Dynamic label layers — derived from the labeling file's open vocabulary ────────
// /vocab returns the distinct label kinds (today word|silence|noise) with a hasText
// flag. We render one toggle + colour per (lane, kind) so adding/renaming a label in
// the labeler flows straight through — the UI never hardcodes a label name.
// VOCAB retired into PF.vocab (store.state.prefs; initialState seeds []); [{kind,hasText}] from /vocab
function labelKey(lane: string,kind: string){ return lane+"::"+kind; }   // stable persistence + LON key
const LABEL_PAL=["#4ea3e0","#c77dff","#ff7b9c","#67d0c0","#d9b24e","#8a93a3","#e0a44e"];
const LABEL_FIXED={ word:"#6fce6f", silence:"#8a93a3", noise:"#e0a44e" };   // pinned defaults
function labelColour(kind: string){
  let line=(LABEL_FIXED as Record<string,string>)[kind];
  if(!line){ let h=0; for(let i=0;i<kind.length;i++) h=(h*31+kind.charCodeAt(i))|0;
    line=LABEL_PAL[Math.abs(h)%LABEL_PAL.length]; }   // new kinds get a stable palette slot
  const m=line.replace("#","").match(/(..)(..)(..)/)!;   // always 6-hex, so the match is non-null
  return { line, fill:"rgba("+parseInt(m[1],16)+","+parseInt(m[2],16)+","+parseInt(m[3],16)+",0.16)" };
}
// Fetch the vocab once: seed layerOn for any new (lane,kind) key (default OFF, like the
// old bound layers), preserving persisted values, then rebuild the sidebar + redraw.
apiGet("/vocab").then(d=>{ PF.vocab=d.kinds||[];
  let sv: Record<string,unknown>={}; try{ sv=JSON.parse(localStorage.getItem("fstLayers")||"{}"); }catch(e){}
  for(const lane of ["fold","src"]) for(const L of PF.vocab){ const k=labelKey(lane,L.kind);
    if(!(k in PF.layerOn)) PF.layerOn[k]=(k in sv)?!!sv[k]:L.kind.startsWith("mark:"); }   // review marks default ON — they exist to be seen
  buildSidebar(); draw(); drawSrc();
}).catch(()=>{});
// rms retired into PF.rms (store.state.prefs; initialState seeds false); waveform shape: false=min/max peaks, true=RMS energy contour
// modeCh (the peak/rms tile-key discriminator) moved into widgets/fold.ts with the tile pipeline.
const RAWCOL="#ff5cf0";                // raw edit-boundary marker (magenta — distinct from blue clips / white word ticks)
// segs/layout/sel retired into V.* (store.state.view; initialState seeds []/[]/-1).
// Optimistic edit state: findings the user just applied (hidden from renderProbs until
// the next authoritative /lint). Whether the next reconcile must dump peak tiles
// (track-level edits / undo — comp-level cuts keep them; see loadSegs) is SY.pendingPeakInvalidate.
// pendingCleared (findings the user just applied) retired into PR.pendingCleared (store.state.problems; initialState seeds an empty Set()).
// viewSig/words/srcWords/refTracks/refClips/srcRef retired into V.* (store.state.view):
//   viewSig   — signature of the last-rendered derived view (see loadSegs)
//   words     — word boundaries (comp time), drawn when zoomed in enough
//   srcWords  — ALL words in source time (incl. cut material), {t,e,w,k}
//   refTracks — refId -> per-track display names (source-panel lanes per ref)
//   refClips  — refId -> per-lane [[lo,hi],…] audio-tau source spans (legal redact regions)
//   srcRef    — refId the srcWords overlay belongs to (main combined sequence)
const WORD_MIN_PXPS=14;                // below this, word marks are too dense — hidden with a hint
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
// srcEdge (active edge drag), hoverSrcEdge (hovered clip edge), srcClickGuard (drag-swallow guard)
// retired into IX.* (store.state.interaction; plain gesture state, initialState seeds null/null/false).
// srcLaneInfo — the per-frame lane geometry {NT,names,ref,cssH,rulerCss,cuts,laneCuts,taus} — is
// rich/non-JSON, so it stays OUT of the store; the `ux` holder that carries it is now widget-private
// (widgets/source-lane.ts), read here through sourceLane.laneInfo() (updateSelBar / doSilenceSel /
// the __src hook below).
// (The pool-chip's live setTimeout `removeArm` moved with updateRemoveAll into widgets/problems.ts.)
// srcPlaying/srcWinS0/srcWinS1/srcLoadingNext live in PB; srcAudio/srcURL live in `media` (widgets/transport.ts).

// ── fold widget forwarders ─────────────────────────────────────────
// The fold geometry/paint/nav lives in widgets/fold.ts; these hoisted forwarders are the late-
// binding seam for the callers CONSTRUCTED BEFORE fold (transport/edits take compToX/clampScroll/
// ensureVisible/jumpTo/segAtBiasAfter/refParam/draw/clearSel via deps) plus the main.ts-resident
// callers (loadSegs/collapse/hash use compToX/clampScroll/relayout/draw). They only run after boot
// (first paint is loadDoc().then(loadSegs) at the very end), so `fold` is live. Forwarders whose sole
// caller was a POST-fold construction (the sourceLane deps) were dropped — those deps reference
// fold.* directly.
function compToX(t: number){ return fold.compToX(t); }
function segAtBiasAfter(t: number){ return fold.segAtBiasAfter(t); }
function ensureVisible(t: number){ fold.ensureVisible(t); }
function jumpTo(t: number){ fold.jumpTo(t); }
function relayout(){ fold.relayout(); }
function clampScroll(){ fold.clampScroll(); }
function refParam(ref: string|null|undefined){ return fold.refParam(ref); }
function draw(){ fold.draw(); }
function clearSel(){ fold.clearSel(); }

// fmt/fmtR/niceStep/fmtDur moved into client/util.ts (the leaf helper module the widgets import
// directly, so they no longer ride the deps objects). parseTime ("45:39" / "45:39.5" / "2735"
// → seconds) moved into widgets/transport.ts with doGoto. setBusy/clearBusy touch DOM (#busy) and are
// used only by main.ts (loadSegs, the project picker, boot), so they stay here.
function setBusy(msg?: string){ A("#busymsg").textContent=msg||"loading\u2026"; A("#busy").classList.add("on"); }
function clearBusy(){ A("#busy").classList.remove("on"); }

function loadSegs(quiet?: boolean){
  if(!quiet) setBusy("loading composition \u2014 fetching audio if needed\u2026");
  // On a QUIET (post-edit) refresh, keep the user's place: which clip is selected and the
  // source-panel focus/scroll. A redact is length-preserving and keeps the comp tau ids, so
  // we can re-find the same clip by tauId (else nearest sourceStart) instead of blanking the
  // source panel to "select a segment above" after every edit.
  const keep = quiet ? {tauId:(V.sel>=0&&V.segs[V.sel])?V.segs[V.sel].tauId:null, srcStart:(V.sel>=0&&V.segs[V.sel])?V.segs[V.sel].sourceStart:null,
    srcFocus:PB.srcFocus, srcHead:PB.srcHead, srcCenter:PB.srcCenter, srcPxps:PB.srcPxps} : null;
  // Data source: local derivation from the client-held doc (A2). `apply` takes the derived
  // view shape — the selection-survival block, cache handling, and DOM/relayout below.
  const apply=(d: DerivedView)=>{
    // Confirm refreshes as a visual NO-OP: the optimistic path already rendered the final
    // state, so when the post-confirm refetch derives the SAME view (the normal case), skip
    // the destructive rebuild entirely — no sel reset, no relayout, no redraw, no srcFocus
    // blank. The screen only changes when the server actually disagreed with what's shown.
    // (SY.pendingPeakInvalidate forces the full path: the pixels need repainting even if the
    // segment geometry is unchanged, e.g. undo of a redact.)
    // refScenes is in the no-op sig: a track redact changes NO comp geometry, but the lane
    // scene (and the reality play schedule derived from it) moved — that must reach V,
    // not early-return.
    const sig=JSON.stringify(d.segments)+"§"+d.total+"§"+((d.words||[]).length)+"§"+(d.srcRef||"")+"§"+JSON.stringify(d.refScenes||{});
    if(quiet&&!SY.pendingPeakInvalidate&&sig===V.viewSig){
      clearBusy();
      if(PR.rows.length){ problems.buildChips(); problems.renderProbs(); }
      problems.loadLint();
      return;
    }
    V.viewSig=sig;
    V.segs=d.segments; V.total=asComp(d.total); V.words=(d.words||[]).slice().sort((a,b)=>a.t-b.t); V.srcWords=d.srcWords||[]; V.srcWordsByRef=d.srcWordsByRef||{}; V.refTracks=d.refTracks||{}; V.refTrackIds=d.refTrackIds||{}; V.refClips=d.refClips||{}; V.srcRef=d.srcRef||null; V.refScenes=d.refScenes||{}; V.removedSpans=d.removedSpans||{}; V.gapKinds=d.gapKinds||{}; V.sel=-1;
    // Peak/blend tiles are keyed by SOURCE-clock window: comp-level edits (cut/trim)
    // don't change source audio, so their tiles stay valid — keeping them kills the
    // full-canvas blank+repaint on every reconcile. Track-level edits (redact/spread/
    // restore) and undo/redo change sequence audio → those flag a real clear.
    // comp-level edits keep source-clock tiles; a fresh load or a track-level edit
    // (SY.pendingPeakInvalidate, set from the op type in the SSE handlers) drops them (A5/R5).
    // A quiet refresh that carries a span (a length-preserving track edit on the sequence
    // clock) drops only the tiles over it — the rest of the canvas keeps its pixels instead
    // of blanking and re-streaming. A non-quiet load, or any op that didn't record a span,
    // still drops everything.
    if(!quiet){ peaksInvalidate("all"); }
    else if(SY.pendingPeakInvalidate){ peaksInvalidate(SY.pendingPeakSpan?{s0:SY.pendingPeakSpan.s0,s1:SY.pendingPeakSpan.s1}:"all"); }
    else { resetInflight(); clearFetchQueue(); }   // keep tiles; abandon stale in-flight/queued jobs
    SY.pendingPeakInvalidate=false; SY.pendingPeakSpan=null;
    transport.resetSrcPanel();   // pause + clear source-panel play/focus/window (media holder lives in widgets/transport.ts now)
    if(keep){ // restore selection + source focus across the edit refresh
      let i=keep.tauId!=null?V.segs.findIndex(s=>s.tauId===keep.tauId):-1;
      if(i<0 && keep.srcStart!=null){ let bd=1e9; for(let j=0;j<V.segs.length;j++){ const s=V.segs[j]; if(s.type!=="kept"||s.sourceStart==null)continue; const dd=Math.abs(s.sourceStart-keep.srcStart); if(dd<bd){bd=dd;i=j;} } }
      if(i>=0){ V.sel=i; if(keep.srcFocus){ PB.srcFocus=true; PB.srcHead=keep.srcHead; PB.srcCenter=keep.srcCenter; PB.srcPxps=keep.srcPxps; A("#src").classList.add("focused"); } } }
    A("#hdr").textContent=V.projName+" \u00b7 "+d.comp;
    const kept=V.segs.filter(s=>s.type==="kept").length, cuts=V.segs.filter(s=>s.type==="visible-cut").length;
    A("#stat").textContent=" \u00b7 "+kept+" kept / "+cuts+" visible-cut / "+V.segs.length+" segs";
    relayout(); drawSrc(); clearBusy(); bootMark("first-draw");
    // Row list truth WITHOUT waiting for the server relint (~1.4s): re-render now from
    // the previous LINT minus the rows just applied (pendingCleared — we know they're
    // gone). Stale rows' compTimes can be off by the cut length until /lint lands.
    if(quiet&&PR.rows.length){ problems.buildChips(); problems.renderProbs(); }
    problems.loadLint();
  };
  // Synchronous local derive off store.doc.resolved — no network. Kept Promise-returning so
  // callers (applyHash, picker, autoRefresh, threshold buttons) are untouched (A2).
  const rp=store.state.doc.resolved, rc=rp?pickCompByName(rp.compositions,V.comp):null;
  const d=rc?deriveView(rp!,rc,{threshold:V.thr}):{comp:V.comp,total:0,segments:[],words:[],srcWords:[],srcWordsByRef:{},refTracks:{},refTrackIds:{},refClips:{},srcRef:null,refScenes:{},removedSpans:{},gapKinds:{}};
  return Promise.resolve().then(()=>apply(d)).catch(e=>{ clearBusy(); A("#hdr").textContent="derive failed: "+e; });
}

// The fold geometry/tile/paint/nav family lives in widgets/fold.ts; the source painter + #src
// handlers + edge-drag in widgets/source-lane.ts. main.ts keeps this
// forwarding drawSrc() so every existing caller + REG_CTX targets the same name; it delegates to the
// sourceLane widget created in boot below (whose own handlers also call it), defined before any paint
// fires (loadDoc().then(loadSegs) at boot), so the forward is always live.
function drawSrc(){ sourceLane.drawSrc(); }

// ── inline editing — drag a kept clip's edge to TRIM (op 1), or use a mute row's
// "Redact {track}" action (op 2). Only active with --allow-write. Like Descript: edge
// handles + ew-resize cursor, word-boundary snap, the trimmed span greyed (not vanished),
// visible undo.
const EDIT=ALLOWWRITE;
// The trim edge-drag gesture family + drawEditOverlay live in widgets/fold.ts; the whole edit surface
// (the optimistic-write driver, tripwireBanner, editMsg/setEditDepths/setHealth, autoRefresh, the
// do-family, sel.deleteOrSilence + ALL edit.* commands) in client/edits-controller.ts, created as
// `edits` in boot below — its deps + dispatch surfaces are documented at the createEditsController
// call site and in that module's header. opInvalidatesPeaks (the
// comp-vs-track peak-drop decision) stays here in main.ts — see the SSE section below.
// (the footer ? shortcuts popover is gone — the rail's keys tab is the keyboard surface;
// feature-detect keeps the bundle booting against an old server's chrome that still has it)
{ const hb=A("#helpBtn"); if(hb) hb.onclick=(e: Event)=>{ e.stopPropagation(); A("#helpPop")?.classList.toggle("on"); }; }
document.querySelectorAll<HTMLElement>(".thr").forEach(b=>b.onclick=()=>{V.thr=+b.dataset.t!;document.querySelectorAll(".thr").forEach(x=>x.classList.toggle("on",x===b));void loadSegs();});


A("#collapse").classList.toggle("on",V.collapse); A("#thrgrp").style.opacity=V.collapse?0.4:1; // reflect default-on
A("#collapse").onclick=()=>{ V.collapse=!V.collapse; A("#collapse").classList.toggle("on",V.collapse);
  A("#thrgrp").style.opacity=V.collapse?0.4:1;
  const anchor=PB.playing?PB.headC:(V.sel>=0&&V.segs[V.sel]&&V.segs[V.sel].outStart!==undefined?V.segs[V.sel].outStart:0);
  relayout(); const W=A("#fold").clientWidth, px=compToX(anchor!); if(px>=0){ V.scrollX=px-W/2; clampScroll(); } draw();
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
    // dynamic per-kind rows — one per discovered label kind (open vocab from /vocab)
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
  relayout(); drawSrc(); }   // the push changes every lane's clientWidth
const railTab=(tab: SbTab)=>()=>{ const open=A("#sidebar").classList.contains("open");
  if(open&&sbTab===tab) openSidebar(false); else { showTab(tab); openSidebar(true); } };
if(A("#railKeys")) A("#railKeys").onclick=railTab("keys");
if(A("#railLayers")) A("#railLayers").onclick=railTab("layers");
if(A("#layersBtn")) A("#layersBtn").onclick=()=>{ showTab("layers"); openSidebar(); }
A("#sbclose").onclick=()=>openSidebar(false);
buildSidebar();

// ── keys panel (second slide-out): the LIVE keyboard surface ─────────────────
// Renders straight from KEYMAP — every row with a `hint`, lit or dimmed by its `when`
// state gate (blue dot + brightness, never colour-pair-coded). Refreshes on a light
// interval only while open, so arming a range / selecting a marquee updates it live.
function buildKeysPanel(){
  const root=A("#keylist"); root.innerHTML="";
  for(const b of KEYMAP){ if(!b.hint) continue;
    const on=b.when?b.when():true;
    const row=document.createElement("div"); row.className="krow"+(on?"":" koff");
    const dot=document.createElement("span"); dot.className="kdot"; dot.textContent=on?"●":"·";
    dot.title=on?"available now":"needs its context (armed finding / range / selection)";
    const kb=document.createElement("kbd"); kb.textContent=b.key;
    const tx=document.createElement("span"); tx.className="ktext"; tx.textContent=typeof b.hint==="function"?b.hint():b.hint;
    row.appendChild(dot); row.appendChild(kb); row.appendChild(tx); root.appendChild(row); }
  // pointer/wheel affordances — always available, not KEYMAP rows
  const g=document.createElement("div"); g.className="kstatic";
  const st=(k: string,t: string)=>{ const r=document.createElement("div"); r.className="krow";
    const d=document.createElement("span"); d.className="kdot"; d.textContent="●";
    const kb=document.createElement("kbd"); kb.textContent=k;
    const tx=document.createElement("span"); tx.className="ktext"; tx.textContent=t;
    r.appendChild(d); r.appendChild(kb); r.appendChild(tx); g.appendChild(r); };
  const gh=document.createElement("div"); gh.className="gh"; gh.textContent="pointer"; g.appendChild(gh);
  st("click","seek · a lint row click arms its finding");
  st("⇧ scroll","zoom the lanes");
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
// widget header), refParam, and the fold geometry/nav compToX/clampScroll/ensureVisible/jumpTo
//. fmt is imported from client/util.ts by the widget itself. drawSrc arrives via REG_CTX at mount.
const transport = createTransport({ draw, refParam, compToX, clampScroll, ensureVisible, jumpTo });
const { dropAudioWindows, updateStatus, startAt, audition, toggleSolo, focusSrc, unfocusSrc, srcStartAt, followTopFromSrc } = transport;
// The edits controller (NOT a widget) owns the whole edit surface. Created here — after
// transport (it uses startAt/dropAudioWindows directly) but before the other widgets, since problems
// takes its queueRow and preview takes its editMsg. Its widget-sourced deps that don't exist yet
// (source-lane laneInfo, problems renderProbs/buildChips, preview pvRecheckHint) ride in as late-
// binding closures — the same trick fold uses for laneInfo (only invoked during gestures/edits, well
// after boot). Its main-resident deps are hoisted functions (loadSegs/loadDoc/renderWarnings/
// opInvalidatesPeaks) + the fold forwarders + the EDIT flag (fmt is imported from util.ts by the controller).
const edits = createEditsController({
  loadSegs, loadDoc, renderWarnings, opInvalidatesPeaks, EDIT,
  clearSel, draw, drawSrc, segAtBiasAfter, ensureVisible,
  startAt, dropAudioWindows,
  renderProbs: () => problems.renderProbs(),
  buildChips: () => problems.buildChips(),
  pvRecheckHint: (op) => preview.pvRecheckHint(op),
});
const { editMsg, setEditDepths, setHealth, autoRefresh, dropOptimismAndResync, queueRow } = edits;
// __optimisticStats stays exposed FROM main.ts (frozen hook shape) off the controller's stats object.
try{ window.__optimisticStats=edits.optimisticStats; }catch(_){}
try{ window.__docCache=docCacheStats; }catch(_){}
// The fold lane is a real widget now (the last canvas): it owns the fold geometry/layout/
// camera, the tile pipeline, the painter + label family, zoom, nav, the trim edge-drag, the marquee,
// and the #fold event handlers. main.ts keeps hoisted FORWARDERS (below, near drawSrc) so every
// existing caller + REG_CTX + the transport/source-lane deps still target the same names — the same
// late-binding trick the drawSrc forwarder uses. It gets transport fns (startAt/audition/unfocusSrc)
// + the source-lane laneInfo getter (updateSelBar reads it; late-binding closure — sourceLane is
// created just below, and laneInfo is only read during gestures, well after boot) + the layer
// helpers/constants that stay in main.ts with the sidebar/layers plumbing (LON/labelKey/labelColour +
// DPR/WORD_MIN_PXPS/COL/RAWCOL/TRACKCOLS + EDIT). The pure formatters fmtR/fmtDur/niceStep + rangeIn
// are imported from client/util.ts by the widget itself. Its trim-commit dispatches exec("edit.trim",
// …) (registered below); it registers fold.showRange + sel.clear itself.
const fold = createFold({ startAt, audition, unfocusSrc, laneInfo: () => sourceLane.laneInfo(),
  LON, labelKey, labelColour, EDIT, DPR, WORD_MIN_PXPS, COL, RAWCOL, TRACKCOLS });
// The source lane is a real widget now: it owns the `ux` holder + srcWindow + drawSrc +
// the #src canvas handlers + the per-track edge-drag family. The forwarding drawSrc() above delegates
// here; the __src hook / updateSelBar / doSilenceSel read ux.laneInfo via sourceLane.laneInfo(). Its
// mount wires the #src listeners and dispatches edits through exec("edit.redactTrack"/"edit.restoreTrack").
// Its main-resident needs ride in on this deps object: the transport fns (updateStatus/audition/focusSrc/
// srcStartAt/followTopFromSrc), the fold geometry + shared canvas helpers (compToX + tilesPeak/drawTiled/
// getLabels/drawLabels/drawFreedom/updateZoomLabel/updateSelBar — used by BOTH drawSrc and the
// main-resident draw(), so passed not moved), the marquee handlers (fold.selMove/fold.selUp — the
// widget's OWN references, not the forwarders, so the window listeners it adds are the exact ones
// fold's selUp removes; a forwarder here would leak as a guarded no-op listener), the layer helpers
// (LON/labelKey) + the EDIT flag + the paint constants (DPR/WORD_MIN_PXPS/COL/TRACKCOLS/TRACKDIM/RAWCOL).
// The pure formatters fmt/fmtR + rangeIn are imported from client/util.ts by the widget itself.
const sourceLane = createSourceLane({ updateStatus, audition, toggleSolo, focusSrc, srcStartAt, followTopFromSrc,
  compToX, tilesPeak: fold.tilesPeak, drawTiled: fold.drawTiled, getLabels: fold.getLabels,
  drawLabels: fold.drawLabels, drawFreedom: fold.drawFreedom, updateZoomLabel: fold.updateZoomLabel,
  updateSelBar: fold.updateSelBar, LON, labelKey, selMove: fold.selMove, selUp: fold.selUp,
  EDIT, DPR, WORD_MIN_PXPS, COL, TRACKCOLS, TRACKDIM, RAWCOL });
// The Problems panel is a real widget now: it owns the PR slice + PROBNAV + the
// tombstone row, and calls back into the still-here edit/fold code via the command stubs
// registered below (edit.* / fold.showRange). Its non-command, non-slice needs ride in on this
// deps object (queueRow, the EDIT flag, the project id, the boot hesitation lexicon; fmt is imported from util.ts).
const problems = createProblems({ queueRow, EDIT, projectId: () => curProjectId, hesitations: BOOT.hesitations });
// The A/B redact-audition mixer is a real widget now: it owns the pv holder + the a/s/d
// keyboard and registers preview.addABButton itself. main.ts drives it through the returned methods
// (pvRecheckHint from onOptimisticConfirm; the __previewAB hook below). Its main-resident needs ride
// in on this deps object (editMsg/audition/opInvalidatesPeaks + the isRedact/probKey classifiers).
const preview = createPreviewAB({ editMsg, audition, opInvalidatesPeaks, isRedact, probKey });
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
  // handlers. It registers fold.showRange (jumpToProblem, was main.ts's stub) + sel.clear itself.
  fold.widget,
];
for(const w of WIDGETS){ register(w); w.mount(REG_CTX); }
// ── the keyboard surface, as a TABLE ──────────────────────────────────
// One row per binding, in PRECEDENCE order (first matching row wins — the else-if the old
// ladder encoded by position). A row fires when `match` (the key + any state condition,
// e.g. L needs an armed range) AND `guard` (target-based typing suppression) both pass; a
// row whose match hits but whose guard fails falls THROUGH to later rows, exactly like the
// old ladder. Event-level policy (preventDefault, shiftKey routing) stays in the row —
// only the action dispatch goes through exec(). Adding a key = adding one row.
const inTag=(e: KeyboardEvent, ...tags: string[])=>tags.includes((e.target as HTMLElement).tagName);
/** Focus is somewhere a key types text: a text-like <input>, a <textarea>, contenteditable. */
const typingTarget=(e: KeyboardEvent)=>{ const t=e.target as HTMLElement|null; if(!t) return false;
  if(t.isContentEditable||t.tagName==="TEXTAREA") return true;
  return t.tagName==="INPUT"&&!["checkbox","radio","range","button","submit","reset","color","file"].includes((t as HTMLInputElement).type); };
interface KeyBinding {
  /** doc only — what the row is, for the reader */ key: string;
  match(e: KeyboardEvent): boolean;
  /** typing suppression; fail = fall through to later rows (old-ladder semantics) */ guard?(e: KeyboardEvent): boolean;
  prevent?: boolean;
  run(e: KeyboardEvent): void;
  /** keys panel: short human description. Rows WITHOUT a hint don't appear in the panel.
   *  A function is resolved on every panel refresh, so a key whose meaning depends on what
   *  is armed can NAME its current action instead of describing one rule's case. */
  hint?: string | (() => string);
  /** keys panel: the row's STATE gate (the non-key half of `match`), evaluated live to
   *  light/dim the panel row. Omitted = always available. Display only — dispatch still
   *  goes through match/guard. */
  when?(): boolean;
}
/** The armed finding's stretch on the sequence clock, padded 1.5 s each side: what keys 1/2
 *  play from one track. Null when nothing is armed or the row's span is on another clock. */
function soloSpan(): [number, number] | null { const f=PB.audFinding;
  if(!f||f.spanClock!=="seq"||f.srcStart==null||f.srcEnd==null) return null;
  return [Math.max(0,f.srcStart-1.5), f.srcEnd+1.5]; }
const KEYMAP: KeyBinding[] = [
  // ⌘Z/⌃Z undo · ⇧⌘Z/⇧⌃Z or ⌃Y redo — the standard pair. preventDefault keeps the browser's
  // own text-field undo from firing; doUndo/doRedo self-guard on SY.editAvail (and the server
  // no-ops a reversal with no target), so this is safe to dispatch unconditionally outside inputs.
  { key:"⌘Z / ⇧⌘Z", hint:"undo / redo the last edit", match:e=>(e.metaKey||e.ctrlKey)&&!e.altKey&&(e.key==="z"||e.key==="Z"), guard:e=>!inTag(e,"INPUT"), prevent:true,
    run:e=>exec(e.shiftKey?"edit.redo":"edit.undo") },
  { key:"⌃Y redo", match:e=>(e.metaKey||e.ctrlKey)&&!e.altKey&&!e.shiftKey&&(e.key==="y"||e.key==="Y"), guard:e=>!inTag(e,"INPUT"), prevent:true,
    run:()=>exec("edit.redo") },
  // Space is play/pause wherever focus sits — a dropdown, a button, the fold — except where
  // it types a space (a text field). It used to stand down on any <select>, so after picking a
  // speed or a comp the focused picker ate every Space. preventDefault keeps a focused select
  // from opening and a focused button from clicking (see the keyup row below).
  { key:"Space", hint:"play / pause (the armed band when one is armed)", match:e=>e.code==="Space", guard:e=>!typingTarget(e), prevent:true,
    run:()=>exec("play.toggle") },
  { key:"r", hint:"toggle raw-edit layers", match:e=>e.key==="r"||e.key==="R", guard:e=>!inTag(e,"INPUT","SELECT"),
    run:()=>exec("layers.toggleRaw") },
  // g: cycle the spectrogram through the source lanes (off → lane 0 → lane 1 → … → off).
  // ONE lane at a time by construction — the store holds a single index, which bounds the
  // spectro tile cache and is what makes the lanes tall enough to read a frequency axis.
  { key:"g", hint:"spectrogram on the next source lane", match:e=>e.key==="g"||e.key==="G",
    guard:e=>!inTag(e,"INPUT","SELECT"),
    run:()=>{ const nt=sourceLane.laneInfo()?.NT??0;
      PB.spectroLane=(nt<1||PB.spectroLane>=nt-1)?-1:PB.spectroLane+1; drawSrc(); } },
  { key:"F8 / ⇧F8 problem walk", match:e=>e.key==="F8", prevent:true,
    run:e=>exec(e.shiftKey?"problems.prev":"problems.next") },
  { key:"n / p", hint:"next / prev finding (also F8 / ⇧F8)", match:e=>e.key==="n"||e.key==="p", guard:e=>!inTag(e,"INPUT","SELECT"),
    run:e=>exec(e.key==="n"?"problems.next":"problems.prev") },
  // 1..9: toggle that choice of the current row's QUESTION (lib/fst/marks.ts) — the armed
  // finding, else the panel cursor. Before the solo keys, so a row that carries a question
  // answers it rather than soloing; inert on every row without one.
  { key:"1-9", hint:"tick that answer on the current row's question", when:()=>problems.hasQuestion(),
    match:e=>/^[1-9]$/.test(e.key)&&!e.metaKey&&!e.ctrlKey&&!e.altKey&&problems.hasQuestion(), guard:e=>!inTag(e,"INPUT","SELECT"),
    run:e=>exec("problems.answerMark",Number(e.key)) },
  // L: toggle audition loop (only meaningful with an armed range — no match otherwise, so
  // other L uses stay possible later).
  // 1 / 2: the armed finding's stretch from ONE source track alone (what that mic heard), to
  // tell a second voice from bleed or a laugh. Sequence-clock rows only (crosstalk, tight seam).
  ...[0,1].map((k): KeyBinding=>({ key:String(k+1), hint:()=>"solo "+(V.srcNames[k]||"track "+(k+1))+" and play the armed stretch (Space stops)",
    when:()=>soloSpan()!==null&&k<V.srcNames.length, match:e=>e.key===String(k+1)&&!e.metaKey&&!e.ctrlKey&&!e.altKey&&soloSpan()!==null&&k<V.srcNames.length, guard:e=>!typingTarget(e),
    run:()=>{ const sp=soloSpan(); if(!sp) return; if(PB.soloTrack!==k) toggleSolo(k); focusSrc(sp[0]); srcStartAt(sp[0]); } })),
  { key:"l", hint:"loop the armed range", when:()=>!!PB.audRange, match:e=>(e.key==="l"||e.key==="L")&&!!PB.audRange, guard:e=>!inTag(e,"INPUT","SELECT"),
    run:()=>exec("aud.loopToggle") },
  // i: ignore the armed finding and advance — the triage loop's third key (F8/Space/i).
  // Gated on the band's OWN finding (playback.audFinding), never the panel cursor: after an
  // Esc, a gutter drag, or a history-row jump the cursor can be stale, and `i` must never
  // ignore a finding that isn't the one armed on screen. Ignoring advances to the next
  // finding (the next Space listens); UN-ignoring (the row was already ignored) stays put.
  { key:"i", hint:"ignore armed finding + next", when:()=>!!PB.audFinding&&!PB.audFinding.mark, match:e=>(e.key==="i"||e.key==="I")&&!!PB.audFinding&&!PB.audFinding.mark, guard:e=>!inTag(e,"INPUT","SELECT"),
    run:()=>{ const row=PB.audFinding; if(!row||row.mark) return; const on=!row.ignored; exec("edit.ignore",{i:row,on}); if(on) exec("problems.next"); } },
  // x / m: act on the ARMED filler (same audFinding gate as `i`; the commands no-op on
  // non-filler rows). x = Remove (comp shortens by the word + tail); m = silence the word
  // in place on the speaker's track — the pause stays, comp length unchanged. `s` is
  // deliberately avoided (preview-ab's a/s/d hover listener owns it).
  // x = the ARMED finding's primary action, whichever rule it is: remove a filler, remove a
  // sliver clip, close a loud cut's seam. One key, because the panel only ever offers one
  // main button per row — problems.armedAction is the single definition both read, so the
  // key and the button can never disagree, and the keys panel NAMES the live action.
  { key:"x", hint:()=>problems.armedActionLabel()??"act on the armed finding", when:()=>!!problems.armedActionLabel(),
    match:e=>(e.key==="x"||e.key==="X")&&!!PB.audFinding, guard:e=>!inTag(e,"INPUT","SELECT"),
    run:()=>exec("problems.actArmed") },
  { key:"m", hint:"silence armed filler in place (pause stays)", when:()=>PB.audFinding?.rule==="tau-filler"&&!!PB.audFinding?.speaker, match:e=>(e.key==="m"||e.key==="M")&&!!PB.audFinding, guard:e=>!inTag(e,"INPUT","SELECT"),
    run:()=>exec("problems.silenceArmed") },
  { key:"⌫", hint:"delete / silence the marquee selection", when:()=>!!(SEL.foldSel||SEL.laneSel), match:e=>(e.key==="Delete"||e.key==="Backspace")&&!!(SEL.foldSel||SEL.laneSel), guard:e=>!inTag(e,"INPUT"), prevent:true,
    run:()=>exec("sel.deleteOrSilence") },
  // ⌫ with no marquee removes the CLICKED clip (V.pick) — never the one playback is on.
  { key:"⌫", hint:"remove the clicked clip", when:()=>!!V.pick, match:e=>(e.key==="Delete"||e.key==="Backspace")&&!!V.pick, guard:e=>!typingTarget(e), prevent:true,
    run:()=>{ const tid=V.pick!; V.pick=null; exec("edit.removeClip",{tauId:tid}); } },
  // The three Escape rows ARE the documented precedence: marquee → source focus → audition
  // disarm. One Esc peels one layer; row order here is that rule.
  { key:"esc", hint:"clear the marquee selection", when:()=>!!(SEL.foldSel||SEL.laneSel), match:e=>e.code==="Escape"&&!!(SEL.foldSel||SEL.laneSel), run:()=>exec("sel.clear") },
  { key:"esc", hint:"deselect the clicked clip", when:()=>!!V.pick, match:e=>e.code==="Escape"&&!!V.pick, run:()=>{ V.pick=null; exec("fold.repaint"); } },
  { key:"esc", hint:"unfocus the source lane", when:()=>PB.srcFocus, match:e=>e.code==="Escape"&&PB.srcFocus, run:()=>exec("focus.comp") },
  { key:"esc", hint:"disarm the audition range", when:()=>!!PB.audRange, match:e=>e.code==="Escape"&&!!PB.audRange, run:()=>exec("aud.disarm") },
];
// A focused button clicks on Space's KEYUP, not keydown, so preventing keydown alone still
// fired it: Space paused, then the button (say #play) clicked and started it again.
window.addEventListener("keyup",e=>{ if(e.code==="Space"&&!typingTarget(e)) e.preventDefault(); });
window.addEventListener("keydown",e=>{
  for(const b of KEYMAP){
    if(!b.match(e)) continue;
    if(b.guard&&!b.guard(e)) continue;   // suppressed while typing — later rows may still claim the key
    if(b.prevent) e.preventDefault();
    b.run(e);
    return; } });

// tick() (the rAF loop driving both playheads + the #time readout) moved into widgets/transport.ts
//; it starts itself in the widget's mount.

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
function syncHash(){ try{ history.replaceState(null,"","#project="+encodeURIComponent(curProjectId)+"&comp="+encodeURIComponent(V.comp)); }catch(e){} }
// The picker's project switch, callable — the #project= deep link routes here too.
function loadProjectById(id: string): Promise<void>{
  ppick.disabled=true; pick.disabled=true;
  for(const o of ppick.options){ o.selected=(o.value===id); }   // deep-link entry: keep the dropdown honest
  setBusy("loading project \u2014 fetching doc + decoding audio\u2026");
  transport.pauseComp();   // pause the comp transport (media holder lives in widgets/transport.ts now)
  exec("aud.disarm");   // a project switch invalidates the armed audition range (audition-design.md)
  PB.winC0=PB.winC1=null;
  SY.selfHeadMoves++;   // our own /load echoes head-moved back to us — swallow it (not a foreign move)
  return apiPostQuery("/load",{project:id}).then(d=>{   // POST: state-swapping, not a plain read
    curProjectId=id;   // the live project is now `id` — loadDoc/copyLocator pick it up (not the boot PROJECTID)
    V.projName=d.project; V.srcNames=d.srcNames||[]; renderWarnings(d.warnings,d.notices); blockOnReturnGate(d.returnGate);   // notices are per-project too — the switched-to project has its own labelings
    const o=ppick.querySelector("option[value=\""+id+"\"]"); if(o)o.textContent=d.project;
    syncChainLink();   // the episode changed with the project
    fillComps(d.comps,d.defaultComp); ppick.disabled=false; pick.disabled=false; V.scrollX=0; syncHash(); return loadDoc().then(()=>loadSegs());   // new project: fetch its /doc, then derive (A4)
  }).catch(e=>{ SY.selfHeadMoves=Math.max(0,SY.selfHeadMoves-1); clearBusy(); A("#hdr").textContent="load failed: "+(e instanceof ApiError?e.status:e); ppick.disabled=false; pick.disabled=false; });   // /load failed → no head-moved broadcast; undo the reservation
}

// refresh: re-fetch the edited doc + re-run lint. Retries through a server restart
// (tsx watch bounces the process on rule-code saves), so this also picks up rule edits.
A("#relintBtn").onclick=async ()=>{ const b=A("#relintBtn"); b.disabled=true; b.textContent="\u21bb refreshing\u2026";
  // POST /reload re-fetches the edited doc + re-runs lint server-side; its `reload` SSE
  // poke hard-reloads every tab. If SSE is unavailable, fall back to an in-place re-derive.
  // The old 30x400ms restart-retry loop is gone: EventSource auto-reconnect + the hello
  // nonce now handle a dev-server bounce (the stale-tab reload).
  SY.selfHeadMoves++;   // /reload also echoes head-moved back to us — swallow our own
  try{ await fetch(apiUrl("/reload"),{method:"POST"}); }catch(e){ SY.selfHeadMoves=Math.max(0,SY.selfHeadMoves-1); }   // POST: state-swapping refetch (server tolerates GET only for the legacy page)
  exec("aud.disarm"); loadDoc().then(()=>loadSegs()).catch(e=>{ A("#hdr").textContent="doc load failed: "+e; });
  b.disabled=false; b.textContent="↻ refresh"; };
document.querySelectorAll<HTMLElement>("#probtable th").forEach(th=>{ if(!th.dataset.sort)return;
  th.onclick=()=>{ const key=th.dataset.sort!; if(PR.sort.key===key)PR.sort.dir*=-1; else {PR.sort.key=key;PR.sort.dir=1;} problems.renderProbs(); }; });
// #undoBtn/#redoBtn wiring + the boot edit-badge/depths moved into the edits controller's mount.

window.addEventListener("resize",()=>{relayout();drawSrc();placeLaneResizers();});
const placeLaneResizers=mountLaneResizers({ PF, relayout, drawSrc, laneCount:()=>sourceLane.laneInfo()?.NT??1 });
// test hook — exposes the canvas layout so the Playwright suite can compute an edge's
// screen pixel for a real drag (read-only snapshot; harmless in normal use).
window.__fst=function(){ return {comp:V.comp, scrollX:V.scrollX, pxps:V.pxps, total:V.total, foldSel:SEL.foldSel, laneSel:SEL.laneSel,
  // audition-range state (additive — docs/audition-design.md): the Playwright bounded-stop
  // + re-arm specs read these alongside the frozen fields above.
  playing:PB.playing, headC:PB.headC,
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
  segs:V.segs.map(function(s,i){ return {type:s.type,tauId:s.tauId,sourceStart:s.sourceStart,sourceEnd:s.sourceEnd,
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
window.__src=function(){ const c=A("#src"); const r=c.getBoundingClientRect();
  return {w0:IX.srcW0,w1:IX.srcW1,lanes:sourceLane.laneInfo(),sel:V.sel,rect:{left:r.left,top:r.top,width:r.width,height:r.height}}; };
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
  const hp=h.get("project"), hc=h.get("comp"), ht=parseFloat(h.get("t")||""), hq=h.get("q");
  // &q=<set>: open the problems panel on that question set (once its /lint has landed)
  const showQ=()=>{ if(hq==null) return; let n=0; const tryQ=()=>{ if(store.state.problems.questionSets.length||++n>40){ exec("problems.showQuestions",hq); return; } setTimeout(tryQ,250); }; tryQ(); };
  const go=()=>{ showQ(); if(isNaN(ht)) return;
    exec("aud.disarm");   // a deep-link retarget is a manual seek — a stale armed range must not survive it
    for(let i=0;i<V.segs.length;i++){ const s=V.segs[i];
      if(s.outStart!==undefined&&s.outEnd!==undefined&&ht>=s.outStart&&ht<s.outEnd){ V.sel=i; break; } }
    PB.headC=asComp(ht); relayout(); V.scrollX=Math.max(0,compToX(ht)-A("#fold").getBoundingClientRect().width/2);
    clampScroll(); draw(); drawSrc(); };
  const hasComp=(n: string)=>{ for(const o of pick.options){ if(o.value===n) return true; } return false; };
  const applyComp=()=>{
    if(hc&&hc!==V.comp&&hasComp(hc)){ V.comp=hc;
      for(const o of pick.options){ o.selected=(o.value===hc); }
      return switchComp().then(go); }
    return Promise.resolve().then(go); };
  if(hp&&hp!==curProjectId&&PROJECTS.some(p=>p.id===hp)) return loadProjectById(hp).then(applyComp);
  return applyComp(); }
window.addEventListener("hashchange",()=>{ applyHash().catch(e=>{ A("#hdr").textContent="load failed: "+(e instanceof ApiError?e.status:e); }); });
// ── SSE sync plane (migration-research/12 A3) ───────────────────────
// One EventSource("/events") replaces the /edit-state poll, the settled watcher, the
// two-phase reconcile, and the live-reload tmp-file handshake all at once. Server events
// are all NAMED, so each gets its own addEventListener (onmessage only catches unnamed
// frames). EventSource auto-reconnects; `hello` re-baselines depths/health on every connect.
// Comp-level edits (cut/trim/delete-range/remove-pool) keep source-clock waveform tiles;
// track-level edits + undo/redo change the sequence audio, so they drop them (A5/R5). The
// applied poke carries the op, so the decision is made at apply time, not guessed.
function opInvalidatesPeaks(op: unknown){ if(typeof op!=="string") return true;
  if(op==="trim"||op==="cut"||op==="delete-range"||op==="remove-taus"||op==="resolve-slivers"||op==="trim-silence"||op.indexOf("remove-pool")===0) return false;
  return true; }   // redact, restore, silence-range, spread, undo, redo, ...
function startSSE(){
  let es;
  try{ es=new EventSource(u("/events")); }catch(_){ return; }   // no SSE (old browser) -> stay on manual refresh
  // hello: first connect baselines depths/health + stashes the serverSession nonce. A
  // RECONNECT carrying a DIFFERENT nonce = the server restarted under us -> hard reload
  // (replaces the live-reload tmp-file dance and closes the stale-tab hole).
  es.addEventListener("hello",function(e){ const d=sseData("hello",e);
    setEditDepths({...(d.stackDepths||{}),avail:d.avail}); setHealth(d.health);
    renderStale(d.stale);   // a page that connected AFTER the change missed the one-shot poke
    const prev=store.state.sync.serverSession;
    if(prev===null){ store.update("sync",function(sy){ sy.serverSession=d.serverSession??null; }); return; }
    if(d.serverSession&&d.serverSession!==prev){ location.reload(); return; }
    // Same-session RECONNECT: EventSource dropped (background-tab throttle, sleep/wake, a
    // transient localhost blip) and any `applied` poke that fired during the gap is lost —
    // it is fire-and-forget with no server replay buffer. hello re-baselines seq on every
    // connect, so catch the view up if the head advanced while we were disconnected. This is
    // the recovery path the deleted /edit-state poll used to provide.
    if(typeof d.seq==="number"&&d.seq!==store.state.doc.seq){ void autoRefresh(); } });
  // applied: the in-memory head advanced (our own POST, another tab, or an external commit).
  // Refetch /doc + re-derive whenever it is a seq we don't already hold. Depths ride along;
  // a remove-pool batch's removed/seconds count surfaces from lastWrite here (its POST is now
  // fire-and-forget — the old /edit-state read that fetched the count is gone).
  es.addEventListener("applied",function(e){ const d=sseData("applied",e);
    if(d.stackDepths) setEditDepths(d.stackDepths);
    // Optimistic in-flight (Chunk 2): the poke at seq baseSeq+1 is either OUR own edit (the
    // write-POST response owns the confirm — a matching refetch here would negate the zero-
    // repaint) or the external edit that will 409 our POST (the 409 handler refetches). Either
    // way the write-POST path resolves it, so swallow exactly that one seq. Depths already rode.
    // Op-aware swallow: only eat the poke when it's plausibly OUR pending op (same op type
    // at exactly baseSeq+1). An undo/other-op poke arriving while an op dangles must NOT be
    // swallowed — that made "hit undo, nothing happens" whenever a pending confirm hung.
    const p=store.state.sync.pending;
    if(p&&d.op&&d.seq===p.baseSeq+1&&isWriteOf(d.op,p.op)) return;   // a ⌘Z comes back as revert:<op>
    const lw=d.lastWrite;
    if(lw&&isWriteOf(lw.op,"remove-pool")&&lw.removed!=null){
      editMsg("removed "+lw.removed+" fillers ("+(lw.seconds!=null?lw.seconds.toFixed(1):"?")+"s) — one undo reverts the batch"); }
    if(d.seq!==store.state.doc.seq){ if(opInvalidatesPeaks(d.op)) SY.pendingPeakInvalidate=true; void autoRefresh(); } });
  // avail: what ⌘Z/⌘⇧Z can reach now, re-derived from the action log AFTER the write's row was
  // appended. Its own frame because the `applied` poke fires in the apply finally, one step before
  // the row exists — riding along there would report the pre-write answer and leave ⌘⇧Z dark
  // immediately after the ⌘Z that enabled it.
  es.addEventListener("avail",function(e){ setEditDepths({avail:sseData("avail",e)}); });
  // settled: durable-persist ack. Success is a no-op (the view is already fresh); a failure
  // is reported on persist-failed. Guard ok===false defensively regardless.
  // The server only ever sends ok:true here (failures come as persist-failed); the guard is defensive.
  es.addEventListener("settled",function(e){ const d: { ok?: boolean; error?: string }=sseData("settled",e);
    if(d.ok===false){ editMsg("save failed: "+(d.error||"persist error"),true); void autoRefresh(); } });
  // persist-failed: the background save failed; the server reverted its head and cleared the
  // undo stack. Resync to the reverted truth + surface the banner.
  es.addEventListener("persist-failed",function(e){ const d=sseData("persist-failed",e);
    // The stack really is empty now; availability is whatever the log says once the abandoned
    // lineage's rows were removed — the server sends it rather than letting us assume 0/0.
    setEditDepths({undo:0,avail:d.avail});
    editMsg(d.error||"save to Descript failed — timeline reverted",true);
    SY.pendingPeakInvalidate=true; void autoRefresh(); });
  // record-failed: the write landed in the document but its History row did not. Everything
  // reversible about that edit lived in that row, so ⌘Z and ↩ simply cannot reach it — a
  // silent one, which is what this event exists to stop. Sticky error line; the fix is human.
  es.addEventListener("record-failed",function(e){ const d=sseData("record-failed",e);
    editMsg("⚠ "+(d.op||"edit")+" applied but was NOT recorded in History — it cannot be undone"
      +(d.error?" ("+d.error+")":""),true); });
  // lint-ready: a stable relint finished — pull the authoritative rows (replaces the client's
  // post-edit lint-refetch guesswork).
  es.addEventListener("lint-ready",function(_e){ problems.loadLint(); });
  // server-stale: a cli//lib/ source file changed on disk. Unlike client/ this CANNOT be
  // picked up by reloading the page — the process has to restart — and unlike the old
  // `tsx watch` setup the server will not do that to you mid-edit. Raise the banner and
  // leave the decision (button, or `POST /restart`) to whoever is editing.
  es.addEventListener("server-stale",function(e){ renderStale(sseData("server-stale",e)); });
  // restarting: the drain has begun. The socket dies when the process exits; EventSource
  // reconnects on its own and the new serverSession in `hello` reloads the page.
  es.addEventListener("restarting",function(e){ const d=sseData("restarting",e); renderStale({restarting:true,inflight:d.inflight}); });
  // client-changed: a client/ source file changed on disk (live-reload; the bundle is
  // rebuilt per request, so reloading IS deploying). Wait out any pending optimistic edit
  // first — a reload mid-confirm would drop the optimism bookkeeping. Server-side changes
  // can't be picked up this way at all — see server-stale above.
  // NEVER out from under someone who is working. A reload costs the whole working position —
  // selection, scroll, the armed range, the problems cursor, the source focus — and none of it
  // is in the hash, so it does not come back. That is the same reason the SERVER half refuses
  // to auto-restart on save ("auto-restart-on-save meant anyone editing the code interrupted
  // whoever was using the app"); the client half reloaded anyway because a browser refresh was
  // assumed to be free. It isn't. So: idle tab → reload as before (that IS the dev loop); tab a
  // human has touched in the last two minutes → offer it and let them take it.
  const RELOAD_QUIET_MS=120_000;
  es.addEventListener("client-changed",function(_e){
    const go=function(){ if(SY.pending){ setTimeout(go,300); return; } location.reload(); };
    if(Date.now()-lastInteractionAt<RELOAD_QUIET_MS){ renderClientStale(go); return; }
    go(); });
  // A foreign commit means our whole in-memory document is a fork. Freeze the UI behind an
  // undismissable overlay — no ✕, no click-through, no Escape — because every affordance
  // behind it now operates on a base Descript has moved past. Reload is the only exit, and
  // it is the correct one: the server re-fetches the live head and rebuilds from it.
  // Amber, not red: red/green carries no meaning for this user (colorblind-safe chrome).
  function blockOnForeignHead(changed?: "tracks-or-sequence" | "compositions-only" | "unknown"){
    if(document.getElementById("foreignhead")) return;   // already up — one modal, not a stack
    const o=document.createElement("div"); o.id="foreignhead";
    o.setAttribute("style","position:fixed;inset:0;z-index:9998;background:rgba(8,10,14,.86);"
      +"display:flex;align-items:center;justify-content:center;font:13px/1.5 system-ui,sans-serif");
    o.innerHTML='<div style="max-width:520px;background:#12161e;border:1px solid #d08b2c;'
      +'border-radius:9px;padding:20px 22px;color:#e6e8ec;box-shadow:0 10px 40px rgba(0,0,0,.6)">'
      +'<div style="font-weight:600;margin-bottom:8px;color:#f0b357">\u26a0 This project changed in Descript</div>'
      +'<p style="margin:0 0 10px">Someone else committed to this project \u2014 the Descript app, or a '
      +'<code>descript edit</code> run. What you are looking at is now a fork of the live document, so '
      +'editing further would compute changes against a base the server has moved past.</p>'
      +(changed==="tracks-or-sequence"?'<p style="margin:0 0 10px"><b>What changed: the tracks or the sequence.</b> The app re-rolls the sequence text from the tracks; on reload the return gate resets it to ours (History rows) if so.</p>'
        :changed==="compositions-only"?'<p style="margin:0 0 10px"><b>What changed: compositions only.</b> The tracks and the sequence are as they were.</p>'
        :changed==="unknown"?'<p style="margin:0 0 10px;opacity:.8">What changed could not be read from the log.</p>':'')
      +'<p style="margin:0 0 14px;opacity:.8">Any unconfirmed edit of yours was not saved. Reload to pick up the current document.</p>'
      +'<button id="fhreload" style="background:#d08b2c;color:#12161e;border:0;border-radius:6px;'
      +'padding:8px 16px;font-weight:600;cursor:pointer">Reload</button></div>';
    document.body.appendChild(o);
    // POST /reload, don't just location.reload(). Reloading the PAGE re-fetches /doc from a
    // server that still holds the pre-divergence document — measured 2026-07-29: the modal
    // cleared, the editor came back fully usable, and the doc served was the stale one, with
    // the server's divergence flag latched so the poll never warned again. Strictly worse than
    // the banner this replaced. POST /reload makes the SERVER re-fetch the live head; it then
    // broadcasts `reload` to every tab, which reloads this page as a side effect.
    const b=document.getElementById("fhreload");
    if(b) b.addEventListener("click",function(){
      const btn=b;
      btn.textContent="Reloading\u2026"; btn.setAttribute("disabled","");
      fetch(apiUrl("/reload"),{method:"POST"}).then(function(){ location.reload(); },function(){ location.reload(); }); });
  }
  // head-moved: the project moved on the server (another tab's /load-/reload, or an external
  // writer). Chunk 2 (B5): freeze writes, DROP all pending optimism (roll back to the last
  // confirmed doc — never rebase onto a foreign head), resync to server truth + relint, raise
  // the merge-alarm banner; un-freeze once consistent. Colorblind-safe amber banner.
  es.addEventListener("head-moved",function(e){ const d=sseData("head-moved",e);
    // Our own /load or /reload echoes head-moved back to us (the server can't exclude the
    // originating tab). Swallow exactly those — no merge alarm, no freeze: we are already
    // resyncing locally via loadDoc(). Only a move THIS tab didn't cause is a real merge event.
    if(SY.selfHeadMoves>0){ SY.selfHeadMoves--; return; }
    // An EXTERNAL move is not recoverable by resyncing in place (plan criterion 4). Our
    // in-memory doc is now a fork of a document someone else advanced, and every view,
    // lint result and pending edit is computed from it. A banner leaves the editor usable
    // and invites exactly the thing that must not happen — more work on a stale base. So
    // external gets a BLOCKING modal whose only exit is a reload; another tab's /load or
    // /reload is benign (same document, we just lag) and keeps the in-place resync.
    if(d.source==="external"){ blockOnForeignHead(d.changed); return; }
    void dropOptimismAndResync("the project moved on the server (another tab)"
      +" — refreshing to the latest. Re-check before editing; run track-sync lint if speakers drifted."); });
  // health: Descript session up/down toggles the write freeze (replaces the 30s /edit-state
  // health poll + the visibilitychange wake).
  es.addEventListener("health",function(e){ setHealth(sseData("health",e)); });
  // reload: the server asks every tab to hard-reload (e.g. after a /reload re-fetch).
  es.addEventListener("reload",function(){ location.reload(); });
}
startSSE();
// Boot: fetch the whole doc once (A2), resolveProject into the store, then derive the first
// view locally. Everything downstream (loadSegs, applyHash) renders from the client-held doc.
loadDoc().then(()=>loadSegs()).then(()=>{ if(location.hash) return applyHash(); else syncHash(); }).catch(e=>{ clearBusy(); A("#hdr").textContent="doc load failed: "+e; });
