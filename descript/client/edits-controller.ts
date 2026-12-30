// client/edits-controller.ts — the edit surface.
//
// NOT a widget: it owns no canvas and no DOM lane. It is widget-neutral by design — any surface
// (the Problems panel, the source lane's edge-drag, the fold lane's trim/marquee, the keyboard)
// invokes an edit through the command table, which is what keeps that table honest. The only DOM
// it touches is the edit surface's OWN status chrome: the #hint status line (hint.ts), the
// #tripwarn/#mergewarn banners (tripwireBanner / the merge-resync warning), and the #editbadge +
// #undoBtn/#redoBtn enabled state (setEditDepths + the button wiring at mount). Those move with the
// functions because they ARE the edit surface's readouts — no other module writes them.
//
// It sends writes; it does not work out what a Problems row's write is. That is lib/fst/row-command.ts,
// which the panel calls so a refusal leaves the row alone, and which hands over a finished command
// (edit.row, `run` below). What is here: the POSTs, what each effect of the page's sync state takes
// (`carryOut`; the state is lib/fst/page-sync.ts, docs/editor-sync.md), undo/redo, and the edits that
// start from a selection rather than a row.
//
// Commands: edit.* and sel.deleteOrSilence (the foldSel-vs-laneSel choice stays inside the body — it
// is the action, not a guard); arg shapes in registry.ts. edit.redo/edit.deleteSel/edit.silenceSel
// have no exec caller today; they exist so any surface can invoke them.
//
// Inbound (main.ts calls these via the returned object): the /events handlers call setEditDepths and
// setHealth, and `dispatch` what they hear of the head; the boot editbadge+depths and the
// #undoBtn/#redoBtn wiring run in the widget's mount(); queueRow rides into createProblems;
// window.__optimisticStats is the exported tally.
//
// Outbound (via the typed `deps`): fetchDoc (GET /doc), redraw (re-derive the view), the banners, the EDIT
// flag, the fold forwarders clearSel/draw/drawSrc/segAtBiasAfter/ensureVisible, the transport method
// dropAudioWindows, the problems methods renderProbs/buildChips, and the preview pvRecheckHint.
//
// This module joins the STRICT tsconfig program (client/tsconfig.check.json). Server calls go
// through client/api.ts, so request bodies and replies are typed by the route contract
// (lib/fst/routes.ts); command args are typed by registry.ts CommandArgs.

import { between, earlier, later, plus } from "../lib/clock-types.js";
import type { CompT, SeqT } from "../lib/clock-types.js";
import { store } from "./store.js";
import type { KeptSegment, ViewSegment } from "../lib/fst/types.js";
import { carriedOutBy, dispatch, once, type Page } from "./page-sync.js";
import { atRest, planFor, shown, whyNotNow, type Effect, type Held, type Touched } from "../lib/fst/page-sync.js";
import { hashDocAsync } from "../lib/hash-doc.js";
import { makeHere, NEEDS_SERVER, tapeOf, type LocalEdit, type MadeHere } from "../lib/fst/made-here.js";
import { Outbox, type Kept, type PostFailed } from "../lib/fst/outbox.js";
import { keep, keepNote, leftBehind, tabName, takeUp, type Note } from "./kept-edits.js";
import { createWaiting } from "./waiting.js";
import { whenIdle, writeCachedDoc } from "./doc-cache.js";
import type { WriteName } from "../lib/fst/write-request.js";
import { invalidate as peaksInvalidate } from "./peaks.js";
import { fmt } from "./util.js";
import { asComp, asRef, asTrack } from "./time.js";
import { rearmSpan } from "./aud-rearm.js";
import { seamCompForCut } from "../lib/fst/cut-seam.js";
import { deleteCommand, ignoreBody, trimCommand, type After, type RowCommand } from "../lib/fst/row-command.js";
import { ownEdgeAfterSpread } from "../lib/fst/spread-follow.js";
import { reasons } from "../lib/fst/cut-rows.js";
import type { IgnoreBody } from "../lib/fst/routes.js";
import { setIgnored } from "../lib/fst/row-state.js";
import { PANEL } from "../lib/fst/row-policy.js";
import { WRITES, writeOutcome, type WriteBody } from "../lib/fst/write-path.js";
import { exec, type IgnoreArg, type RedactTrackArg, type RemovePoolArg, type RestoreTrackArg, type RevertArg, type MusicArg, type SpaceArg, type SplitArg, type Widget } from "./registry.js";
import { musicSays } from "../lib/fst/music-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import { OTHER_PROJECT } from "../lib/fst/refusal.js";
import type { EditAvail, EditConfirmed, EditPath, EditQueued, EditReply, HeadRef, LastWrite, RouteBody, RouteResponse } from "../lib/fst/routes.js";
import { A } from "./dom.js";
import { showHint } from "./hint.js";
import { headSpan } from "./trim-drag.js";
import { gapBefore, spaceBeside, spaceNow, spaceStart } from "./space-drag.js";
import { changesAudio } from "./edit-effects.js";
import { apiGet, apiPost, ApiError, PAGE_ID } from "./api.js";
import { trackById } from "../lib/id-types.js";
import { NO_TRACK } from "./source-frame.js";

export interface EditsDeps {
  /** GET /doc, resolved for the composition on screen — main.ts */
  fetchDoc: () => Promise<{ project: string; held: Held<ResolvedProject> }>;
  /** the copy of the document this browser has, when there is one that can be edited — main.ts */
  savedCopy: () => Promise<Held<ResolvedProject> | null>;
  /** an edit made while the server cannot be reached waits here for it */
  offlineEdits: boolean;
  /** derive the view from the store's document and paint it; `touched`: what of the audio is new — main.ts */
  redraw: (touched: Touched) => Promise<unknown>;
  /** the project's first document did not come — main.ts */
  neverLoaded: (error: string) => void;
  /** put up, or take down, the notice of a page that has to be loaded again — main.ts */
  block: (page: Page) => void;
  /** render the amber merge-desync banner list (main.ts renderWarnings) */
  renderWarnings: (list: { message: string }[]) => void;
  /** --allow-write is on (main.ts EDIT = ALLOWWRITE); fixed at boot */
  EDIT: boolean;
  /** clear both lanes' marquee (fold forwarder) */
  clearSel: () => void;
  /** DIRECT fold repaint (fold forwarder) */
  draw: () => void;
  /** source-lane repaint (fold forwarder → sourceLane) */
  drawSrc: () => void;
  /** the clip ending at/just before comp-time t (fold forwarder) */
  segAtBiasAfter: (t: CompT) => number;
  /** scroll only if comp-time t is off-screen (fold forwarder) */
  ensureVisible: (t: CompT) => void;
  /** seek + play the comp transport at comp-time c (transport) */
  /** drop BOTH cached audio windows, returning the resume point (transport) */
  dropAudioWindows: () => () => void;
  /** re-render the Problems table body (problems widget) */
  renderProbs: () => void;
  rowChanged: () => void;
  /** ask for the Problems rows again (problems widget) */
  loadLint: () => void;
  /** put the playhead there, in sight — main.ts */
  goTo: (comp: string, t: CompT) => void;
  /** rebuild the Problems filter chips (problems widget) */
  buildChips: () => void;
  /** the "re-check as A/B" hint appended to a track-edit confirm (preview widget) */
  pvRecheckHint: (op: string) => string;
}

/** The undo/redo state a server reply may carry (any of /edit-state, a write reply, an SSE frame). */
export interface EditDepthsIn {
  undo?: number;
  avail?: Partial<EditAvail>;
}

/** A write POST's text for the status line: the server's message, else what was thrown. */
function errText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : String(err);
}

export interface EditsController {
  widget: Widget;
  /** fold a server payload's undo/redo state into the toolbar (SSE + boot + every write reply):
   *  `avail` (log-derived) gates the buttons, `undo` is the snapshot stack depth kept for
   *  diagnostics. Either may be absent; a call with neither just repaints from current state. */
  setEditDepths: (d?: EditDepthsIn | EditQueued | null) => void;
  /** Descript-session health → the write freeze (SSE) */
  setHealth: (h: { ok?: boolean; reason?: string; why?: string } | null | undefined) => void;
  /** the last redraw, done */
  drawn: () => Promise<unknown>;
  /** Edits wait here for the server when it cannot be reached (lib/fst/outbox.ts); null: this server does not
   *  want that, and an edit is made now or not at all. */
  waits: Waits | null;
  /** mark a row queued + disable its buttons while an edit is in flight (into problems) */
  queueRow: (tr: HTMLElement | null) => void;
  /** the session optimistic-confirm tally, exposed on window from main.ts */
  optimisticStats: Record<string, number>;
}

/** What main.ts tells of the line. */
export interface Waits {
  connected: (health: { ok?: boolean; reason?: string } | null | undefined) => void;
  cut: () => void;
  /** try now */
  poke: () => void;
  saved: (ids: readonly string[]) => void;
  notSaved: (why: string) => void;
  /** every edit so far is on the disk */
  stored: () => Promise<void>;
  /** the server does not answer, or cannot save */
  down: () => boolean;
}

/** How long an answer to an edit is waited for before it is asked for again. */
const GIVE_UP_MS = 12_000;
/** How often an edit is asked after, where none is kept to be sent later. */
const TRIES = 3;
/** ms — the timeline is copied into the browser when edits have been quiet for so long. */
const COPY_AFTER_MS = 5_000;

/** What was mended with a write, for the end of its line. */
const alsoMended=(w: { mended?: string[] } | null): string => w?.mended?.length ? " · also: "+w.mended.join(", ") : "";

/** Did the server say no? What stands before it, or nothing at all, is no answer. */
const answeredBy=(err: unknown): boolean => err instanceof ApiError&&err.payload.error!==undefined;
const timedOut=(err: unknown): boolean => err instanceof DOMException&&err.name==="TimeoutError";
/** ms — before an edit is asked after again when the line itself failed. */
const ASK_AGAIN_MS = 1_500;

/** The head a refusal carries. */
function headOf(err: unknown): HeadRef | undefined {
  if(!(err instanceof ApiError)) return undefined;
  const { projectId, seq, hash }=err.payload;
  return projectId!==undefined&&seq!==undefined&&hash!==undefined ? { projectId, seq, hash } : undefined;
}

export function createEditsController(deps: EditsDeps): EditsController {
  const { fetchDoc, savedCopy, offlineEdits, loadLint, goTo, redraw, neverLoaded, block, renderWarnings, EDIT,
    clearSel, draw, drawSrc, segAtBiasAfter, ensureVisible,
    dropAudioWindows, renderProbs, rowChanged, buildChips, pvRecheckHint } = deps;
  const SY = store.state.sync;
  const V = store.state.view;
  const PB = store.state.playback;
  const PR = store.state.problems;
  const SEL = store.state.selection;

  // What this page posts names the comp being worked on, always: a composition's edit is made in it,
  // and the action log scopes each History row to it (a track's edit works in none of its own).
  type PageBody<P extends EditPath> = RouteBody<P> & (P extends `/edit/${string}` ? { comp: string } : object);
  type PageWrite<O extends WriteName> = WriteBody<O> & PageBody<(typeof WRITES)[O]["path"]>;
  const post=<P extends EditPath>(path: P, body: PageBody<P>, giveUpMs?: number): Promise<RouteResponse<P>> => apiPost(path,{...body,projectId:SY.page.project,maker:"editor" as const},giveUpMs);
  // An edit made here: a body with baseSeq is answered after apply, with the new head. Anything else is a
  // server that did not take the write as optimistic.
  function postEdit<P extends EditPath>(path: P, body: PageBody<P>): Promise<EditConfirmed> {
    return post(path,body,GIVE_UP_MS).then(function(d: EditReply){
      if(!("hash" in d)) throw new Error("the server queued an optimistic write instead of confirming it");
      return d; }); }
  // The permanent hash-confirm tripwire banner (B3): distinct BLUE bar (the merge alarm is
  // amber) with the ⚠ glyph — never colour-only (colorblind-safe). Created lazily by the bundle
  // page's JS only, so the shared HTML shell / legacy page are untouched. Dismissible.
  function tripwireBanner(op: string){ let el=A("#tripwarn");
    if(!el){ el=document.createElement("div"); el.id="tripwarn";
      el.style.cssText="flex:0 0 auto;padding:9px 14px;background:#0d2333;border-bottom:1px solid #1c496b;border-left:4px solid #3b7fe0;color:#a9d3ff;font-size:12px";
      const mw=A("#mergewarn"); if(mw&&mw.parentNode) mw.parentNode.insertBefore(el,mw.nextSibling); else document.body.insertBefore(el,document.body.firstChild); }
    el.innerHTML="<div><span style=\"font-weight:700;margin-right:7px\">⚠</span>client engine diverged on "+String(op)
      +" — running in server-truth mode for it; edits are safe."
      +" <button id=\"tripx\" style=\"margin-left:8px\">dismiss</button></div>";
    el.style.display="block";
    const b=A("#tripx"); if(b) b.onclick=function(){ el.style.display="none"; }; }
  // The toolbar buttons gate on SY.editAvail — the server's LOG-derived answer to "is there a
  // row ⌘Z/⌘⇧Z can reverse", the same question /undo and /redo ask before they act. They used to
  // gate on the snapshot stack depths, which is a different question and was wrong both ways: an
  // undo goes through applyBatchEdits, which cleared the redo stack, so ⌘⇧Z went dark immediately
  // after the ⌘Z that made a redo possible; and a restarted server has empty stacks, so ⌘Z was
  // dead against a log full of undoable rows. The redo stack has since been deleted outright; the
  // undo depth still rides along (SY.editDepths) as a diagnostic the Playwright drain reads.
  // A round-trip write's reply (EditQueued) carries neither field: passing it just repaints.
  function setEditDepths(d?: EditDepthsIn | EditQueued | null){
    if(d&&"undo" in d&&typeof d.undo==="number"){ SY.editDepths={undo:d.undo}; }
    if(d&&"avail" in d&&d.avail){ SY.editAvail={undo:!!d.avail.undo,redo:!!d.avail.redo};
      // The compensating batches ⌘Z / ⌘⇧Z would apply, computed server-side against the head
      // named by planSeq. Carried so undo can APPLY LOCALLY (the ordinary optimistic path)
      // instead of round-tripping; computeRevert itself can't run in the browser.
      SY.undoPlan=d.avail.undoPlan??null;
      SY.redoPlan=d.avail.redoPlan??null;
      SY.planSeq=typeof d.avail.planSeq==="number"?d.avail.planSeq:-1; }
    const ub=A("#undoBtn"), rb=A("#redoBtn");
    if(ub){ ub.style.display="inline-block"; ub.disabled=!SY.editAvail.undo&&!mine(); }
    if(rb){ rb.style.display="inline-block"; rb.disabled=!SY.editAvail.redo&&!canRedo(); } }
  // Descript-session health: while the server can't persist (JWT expired / app
  // closed) it 503s all writes — mirror that here by disabling the edit
  // affordances, so the freeze is visible BEFORE a click. Ignore buttons stay
  // live (they're local review state, no Descript involved). An idle poll keeps
  // the verdict current even when no edits are flowing.
  // The session's health is one of the two things that turn edits off; the other is a page that has to be
  // loaded again. `SY.frozen` is both (body.frozen, the #fold/#src mousedown guards, the row actions).
  function repaint(page: Page){ copySoon(); const off=page.at==="forked"||page.at==="elsewhere", f=SY.healthFrozen||off;
    if(f!==SY.frozen){ SY.frozen=f; document.body.classList.toggle("frozen",f); }
    const fetching=page.at==="behind"&&page.fetch!=="failed";
    const rb=A("#relintBtn"); if(rb){ rb.disabled=fetching; rb.textContent=fetching?"↻ refreshing…":"↻ refresh"; }
    if(!fetching&&resume){ const go=resume; resume=null; if(!off) void drawn.then(go); }
    block(page);
    box?.replay(); }   // the edits that wait, on the document that is here now
  function setHealth(h: { ok?: boolean; reason?: string; why?: string } | null | undefined){ if(!h||!EDIT) return;
    if(box){ box.health(h); return; }   // edits wait for it, and the badge says so
    const was=SY.healthFrozen; SY.healthFrozen=(h.ok===false);
    if(SY.healthFrozen===was) return; repaint(SY.page);
    showHint(SY.healthFrozen?"editing frozen — "+(h.reason||"Descript session unavailable")
            :"editing re-enabled",SY.healthFrozen,h.why); }
  function queueRow(tr: HTMLElement | null){ if(!tr)return; tr.classList.add("queued");
    tr.querySelectorAll("button").forEach(function(x){ x.disabled=true; }); }
  /** What a write's caller is told: `after` once it is on the timeline, `failed` when it did not happen. */
  interface Outcome { after?: (did: LastWrite | null) => unknown; failed?: () => void }
  /** A write not answered yet: how it is sent, and who waits for it. */
  interface Out { send: (base: number | null) => void; failed?: () => void; made?: () => void }
  const out=new Map<number, Out>();
  let ids=0;
  /** the last redraw, done */
  let drawn: Promise<unknown>=Promise.resolve();
  /** starts again the play that a refetch stopped while it still waited for its audio */
  let resume: (() => void) | null=null;
  // The loaded audio windows are renders of the document before: play after an edit would reuse them, with
  // the removed audio in it. A window that is sounding is left alone and dropped on the next pause or load.
  function audioIsOld(): () => void { if(PB.going?.sounding){ SY.audioStale=true; return function(){}; } return dropAudioWindows(); }

  /** Do what the page's sync state asks for. */
  function carryOut(e: Effect<ResolvedProject>): void {
    switch(e.do){
      case "draw": drawn=redraw(e.touched); return;
      case "send": if(!box?.send(e.id)) out.get(e.id)?.send(e.base); return;
      case "fetch":
        if(!resume&&shown(SY.page)){ clearSel(); resume=audioIsOld(); }   // a structural change invalidates a marquee's times
        fetchDoc().then(function(d){ box?.alive(); dispatch({ev:"doc",n:e.n,...d}); },async function(err){
          const { page }=SY, held=box&&page.at==="behind"&&!page.base ? await savedCopy().catch(()=>null) : null;
          if(!answeredBy(err)) box?.cut();
          dispatch({ev:"no-doc",n:e.n,error:errText(err),...(held?{held}:{})}); });
        return;
      case "no-doc":   // the view on screen is older than the document: the ↻ button retries
        if(shown(SY.page)){ if(!box||box.state.up) showHint("refresh failed: "+e.error+" — the view may be stale",true); } else neverLoaded(e.error);
        return;
      case "confirmed": {
        const w=e.write, o=out.get(w.id); out.delete(w.id); tally(w.op,"match"); o?.made?.();
        // a track edit's true waveform, now that the server has the audio of it
        if(w.touched){ peaksInvalidate(w.touched); draw(); drawSrc(); }
        audioIsOld()();   // a play still loading starts over on the new audio
        return; }
      case "dropped": {
        const kept=new Set(e.ids), ids=box ? box.letGo(e.ids) : e.ids;
        for(const id of ids) kept.delete(id);
        for(const id of kept) out.delete(id);   // they stay, and go again
        if(!ids.length) return;
        for(const id of ids){ out.get(id)?.failed?.(); out.delete(id); tally("write "+id,"dropped"); }
        const also=ids.length>1 ? " (and "+(ids.length-1)+" more made after it)" : "";
        showHint(e.text+also,true);
        if(e.moved) renderWarnings([{message:"the project moved on the server — your last edit lost the race. Refreshed to the latest; re-check before editing, "
          +"and run track-sync lint if speakers drifted. Your unconfirmed edit was dropped"+also+" — re-check and re-apply."}]);
        return; }
      case "held": out.get(e.write.id)?.failed?.(); out.delete(e.write.id); tally(e.write.op,"held"); showHint("not made: "+e.text,true); return;
      case "diverged":
        store.update("sync",function(s){ s.optimistic[e.op]=false; });
        tally(e.op,"mismatch"); tripwireBanner(e.op); return; } }
  carriedOutBy({ carryOut, repaint });

  // ── edits that wait for the server ──

  /** ignore marks the server has not been told of */
  const notes: Note[]=[];
  let telling=false;
  /** what the server answered to a kept edit, until it is confirmed */
  const answers=new Map<string, EditConfirmed>();
  /** Where in the composition an edit is, for "go there": a track's is where the person was listening. */
  function placeOf(e: MadeHere): number {
    const clip=(id: string, at: (s: KeptSegment) => number)=>{ const s=clipNow(id); return s ? at(s) : PB.headC; };
    switch(e.op){
      case "delete-range": return e.t0;
      case "trim": return clip(e.tauId,(s)=>e.edge==="start"?s.outStart:s.outEnd);
      case "cut": return e.tauId===undefined ? PB.headC : clip(e.tauId,(s)=>s.outStart+Math.max(0,e.s0-s.sourceStart));
      case "split": return clip(e.tauId,(s)=>s.outStart+Math.max(0,e.toSrcTime-s.sourceStart));
      case "space": return spaceStart(V.segs,e.at)??PB.headC;
      case "music": { const { change }=e; if(change.do==="space") return clip(change.clip,(s)=>s.outStart);
        return change.do==="move" ? change.to : V.beds.find((b)=>b.layers.some((l)=>e.bed.includes(l.id)))?.start??PB.headC; }
      case "remove-taus": return e.tauIds[0]===undefined ? PB.headC : clip(e.tauIds[0],(s)=>s.outStart);
      case "redact": case "restore": case "silence-range": case "undo": case "redo": return PB.headC; } }
  /** Keep the timeline in the browser, to open the page on with no server: the one the first waiting edit was
   *  made on, or the one on the screen. */
  let copied="", copying: ReturnType<typeof setTimeout> | undefined;
  function copySoon(){ if(!box) return; clearTimeout(copying); copying=setTimeout(function(){ whenIdle(copyNow,0); },box.state.up?COPY_AFTER_MS:200); }
  function copyNow(){ const { page }=SY, first=box?.waiting.find((k)=>k.project===page.project);
    if(!box||!("base" in page)||!page.base||page.base.seq<0) return;
    const hash=first ? first.base : page.base.hash, doc=hash&&box.docOf(hash);
    if(!doc||copied===hash) return;
    void writeCachedDoc(page.project,hash,doc.doc).then(function(){ copied=hash; }); }
  function onLine(){ badge?.paint(); setEditDepths(); copySoon(); if(box?.state.up) sendNotes(); }
  const box: Outbox<ResolvedProject, MadeHere> | null=!EDIT||!offlineEdits ? null : new Outbox<ResolvedProject, MadeHere>({
    page: ()=>SY.page, dispatch, make: makeHere, capture: tapeOf, hash: (d)=>hashDocAsync(d.doc), keep,
    post: async function(e,body){
      try{
        const r: EditReply=await apiPost(WRITES[e.op].path as "/undo",{...body,maker:"editor"},GIVE_UP_MS);
        if(!("hash" in r)) throw new Error("the server queued the edit instead of confirming it");
        answers.set(e.id,r);
        return r;
      } catch(err){
        const said=err instanceof ApiError ? { status:err.status, payload:err.payload } : {};
        throw Object.assign(new Error(errText(err)),said) satisfies PostFailed; } },
    later: function(ms,run){ const t=setTimeout(run,ms); return function(){ clearTimeout(t); }; },
    now: ()=>Date.now(), newId: ()=>++ids, pageId: PAGE_ID, get tab(){ return tabName(); }, changed: onLine,
    probe: ()=>apiGet("/edit-state",{}).then(()=>true,answeredBy),
  });
  const badge=box&&createWaiting(()=>({ line:box.state, waiting:box.waiting, held:box.heldBack, notes:notes.length, unstored:box.unstored, project:SY.page.project, on:(id)=>box.on(id) }),{
    goThere:function(k){ if(k.says.at!==undefined) goTo(k.says.comp,asComp(k.says.at)); },
    drop:function(id){ box.drop(id); } });
  if(box) takeUp().then(function(had){ notes.push(...had.notes); box.load(had.edits); },function(err: unknown){ box.unstored=true; box.load([]); showHint("edits cannot be kept in this browser: "+errText(err),true); });
  else if(EDIT) leftBehind().then(function(n){ if(n>0) showHint(n+(n===1?" edit made":" edits made")+" with no connection still in this browser: started with --offline-edits, the editor sends them",true); },function(){});
  const waits: Waits | null=box&&{ connected:(h)=>{ box.connected(h); sendNotes(); if(PR.lintError) loadLint(); }, cut:()=>{ box.cut(); }, poke:()=>{ box.poke(); }, saved:(x)=>{ box.saved(x); }, notSaved:(why)=>{ box.notSaved(why); }, stored:()=>box.stored(), down:()=>!box.state.up };

  // A write the server works out. It is answered at once with a ticket, and /edit-state tells what became of
  // that ticket once it is applied: a refusal is not an accepted write (⌘Z on a row the document has moved
  // under once said "undone" and changed nothing). `okMsg` shows once it is accepted or, as a function of
  // what the write did, once it is applied. Resolves when the page shows it, or with why not said.
  function roundTrip<O extends WriteName>(op: O, body: PageWrite<O>, okMsg?: string | ((did: LastWrite | null) => string)): Promise<{ refused: boolean; did: LastWrite | null }> {
    if(box&&!box.state.up){
      showHint(op+" not made: there is no connection, and "+(NEEDS_SERVER[op]??"this one has to be worked out on the server"),true,box.state.why??undefined);
      return Promise.resolve({refused:true,did:null}); }
    const id=++ids;
    return new Promise(function(resolve){
      const refused=function(text: string, head?: HeadRef){ dispatch({ev:"refused",id,why:"failed",text,head}); };
      const send=function(){
        post(WRITES[op].path as (typeof WRITES)[O]["path"],body).then(function(rs){
          if(typeof okMsg==="string") showHint(okMsg);
          setEditDepths(rs);
          return apiGet("/edit-state",{write:rs.ticket}).catch(function(){ return null; }); }).then(function(d){
          if(d) setEditDepths({undo:d.undo,avail:d.avail});
          const o=writeOutcome(d?.last,op);
          if("refused" in o){ refused(op+" refused: "+o.refused,d?.head); return; }
          const did="did" in o ? o.did : null;
          if(!out.delete(id)) return;   // given up meanwhile, and said
          if(typeof okMsg==="function") showHint(okMsg(did)+(op==="repair"?"":alsoMended(did)));
          else if(okMsg!==undefined&&did?.mended) showHint(okMsg+alsoMended(did));
          dispatch({ev:"done",id,head:d?.head??null});
          void once(atRest).then(function(){ return drawn; }).then(function(){ resolve({refused:false,did}); });
        },function(err){ refused(WRITES[op].fail+": "+errText(err),headOf(err)); }); };
      out.set(id,{ send, failed:function(){ resolve({refused:true,did:null}); } });
      dispatch({ev:"ask",ask:{id,op,audio:changesAudio(op)}}); }); }
  function tellRoundTrip<O extends WriteName>(op: O, body: PageWrite<O>, okMsg: string, tell: Outcome){
    void roundTrip(op,body,okMsg).then(function(r){ return r.refused ? tell.failed?.() : tell.after?.(r.did); }); }
  // Make an edit this client can build itself: applied here at 0 ms and confirmed by hash, or by the server
  // when this kind is off (a mismatch) or edits are (it says why). `touched`: the audio it changes, when that
  // is less than all of it. `after` runs on the edited timeline either way.
  function commitEdit<E extends LocalEdit>(edit: E, body: PageWrite<E["op"]>, okMsg: string, tell: Outcome = {}, touched?: Touched){
    const op: E["op"]=edit.op, why=whyNotNow(SY.page,box!==null);
    if(why!==null){ showHint(op+" not made: "+why,true); tell.failed?.(); return; }
    if(SY.frozen||!SY.optimistic[op]){ logSkip(op,SY.frozen?"write-frozen":"op disabled for the session (tripwire latched after a mismatch)"); tellRoundTrip(op,body,okMsg,tell); return; }
    redos.length=0;
    editHere(op,edit,body,okMsg,tell,touched); }
  // Make a planned write (lib/fst/row-command.ts): a Problems row's action, a trim drag's commit or a
  // deleted range. The four this client can build itself go the optimistic way; the server owns the
  // rest — an absorb is two coupled edits, a merge re-derives its run, a spread moves everything after it.
  function run(c: RowCommand, failed?: () => void){
    showHint(c.busy);
    const own=c.after.kind==="follow-spread"&&c.after.own ? clipNow(c.after.own.tauId) : null;
    const tell: Outcome={ failed, after:function(){ return landed(c.after,own); } };
    switch(c.write){
      case "trim": commitEdit({op:"trim",...c.body,toSrcTime:asRef(c.body.toSrcTime)},c.body,c.ok,tell); return;
      case "cut": commitEdit({op:"cut",...c.body,s0:asRef(c.body.s0),s1:asRef(c.body.s1)},c.body,c.ok,tell); return;
      case "delete-range": commitEdit({op:"delete-range",...c.body,t0:asComp(c.body.t0),t1:asComp(c.body.t1)},c.body,c.ok,tell); return;
      case "redact":   // that speaker's track time, a different axis from the waveform tiles': all of them drop
        commitEdit({op:"redact",clock:"track",track:c.body.track,s0:asTrack(c.body.s0),s1:asTrack(c.body.s1)},c.body,c.ok,tell); return;
      case "spread": case "merge": case "absorb": case "trim-silence": tellRoundTrip(c.write,c.body,c.ok,tell); } }
  /** What a planned write asked for once it is on the timeline. */
  function landed(a: After, own: KeptSegment | null): unknown {
    switch(a.kind){
      case "none": return;
      case "listen": armResolveListen(asComp(a.c0),asComp(a.c1)); return;
      case "splice": reseatAtSeam(seamCompForCut(V.segs,a.s0,a.s1,a.sourceId)); return;
      case "reseat": reseatAtSeam(asComp(a.t)); if(a.play) exec("play.toggle"); return;
      case "show": ensureVisible(asComp(a.t)); draw(); drawSrc(); return;
      case "follow-spread": return followSpread(a,own); } }
  /** After a space was made or changed: hear it, and with `pick` have ⌫ and its ends to hand. */
  function onSpace(gap: Extract<ViewSegment, { type: "silence" }>, pick: boolean){
    if(pick){ SEL.edge=null; V.pick=gap.tauId; V.sel=V.segs.indexOf(gap); }
    armResolveListen(gap.outStart,gap.outEnd); }
  function setSpace({at,was,seconds,pick=false,play}: SpaceArg){ const from=spaceStart(V.segs,at);
    const okMsg=seconds===0?"space taken out ("+was.toFixed(2)+"s)":was>0?"space "+was.toFixed(2)+"s → "+seconds.toFixed(2)+"s":"put in "+seconds.toFixed(2)+"s of space";
    const after=function(){ const gap="gap" in at?spaceNow(V.segs,at):gapBefore(V.segs,at.before);
      if(gap) onSpace(gap,pick); else reseatAtSeam(from);
      if(play) exec("play.toggle"); };
    commitEdit({op:"space",comp:V.comp,at,seconds},{comp:V.comp,seconds,...at},okMsg,{after}); }
  function music({bed,change}: MusicArg){ commitEdit({op:"music",comp:V.comp,bed,change},{comp:V.comp,bed,change},(change.do==="space"?"":"music ")+musicSays(change)); }
  function split({tauId,at,space,bare}: SplitArg){
    const after=function(){ const segIdx=V.segs.findIndex(s=>s.type==="kept"&&s.tauId===tauId), next=segIdx<0?null:spaceBeside(V.segs,{segIdx,edge:"end"}), gap=next&&spaceNow(V.segs,next);
      if(gap) onSpace(gap,true); else exec("edge.pick",{tauId,edge:"end"}); };
    const body={comp:V.comp,tauId,toSrcTime:at,...(space?{space}:{})};
    if(bare!==undefined){ commitEdit({op:"split",...body},body,bare); return; }
    commitEdit({op:"split",...body},body,space?"split, with "+space.toFixed(2)+"s of space":"split — the cut is picked: . adds space",{after}); }
  // ── marquee selection (both lanes) ──
  // The marquee and its floating bar are widgets/marquee.ts; both its button and ⌫ dispatch
  // exec("sel.deleteOrSilence") (registered below → doDeleteSel/doSilenceSel).
  function doDeleteSel(){ if(!SEL.foldSel)return; const {t0,t1}=SEL.foldSel; deleteRange(t0,t1); }
  function deleteRange(t0: number, t1: number){ clearSel(); run(deleteCommand(t0,t1,V.comp)); }
  function doSilenceSel(){ if(!SEL.laneSel)return; const d=SEL.laneSel; clearSel();
    // The track FROZEN at marquee creation (SEL.laneSel.trackRef), NOT the source frame's lane d.lane
    // re-resolved here — a #fold reseat repaints the source panel with a different lane set, so
    // commit-time resolution can silence the wrong track (see store.ts SelectionSlice.laneSel).
    const sp=d.name;
    if(!d.trackRef){ showHint(NO_TRACK,true); return; }
    const track=trackById(d.trackRef);
    showHint("silencing "+sp+"…");
    const params={kind:"track" as const,comp:V.comp,track,s0:d.s0,s1:d.s1};
    const okMsg="silenced "+sp+" "+fmt(d.s0)+"–"+fmt(d.s1)+" ("+(d.s1-d.s0).toFixed(2)+"s)";
    // Optimistic (B1): track-form delete-range (silence-range) is track-level — it silences a
    // sequence span on one lane, changing the sequence audio → the waveform refreshes on confirm.
    commitEdit({op:"silence-range",track,s0:d.s0,s1:d.s1},params,okMsg); }
  // silence ONE track over [s0,s1], sequence time: the source-panel cut-line drag. A row's mute is `run`'s.
  function redactTrack({label,track,s0,s1,okMsg}: RedactTrackArg){ showHint("redacting "+label+"…");
    const params={clock:"seq" as const,comp:V.comp,track,s0:s0,s1:s1};
    const ok=okMsg||("redacted "+label);
    // Optimistic (B1): redact is track-level — it splits the track scene with a gain:0 spacer,
    // changing the sequence audio → the waveform refreshes on confirm.
    // Length-preserving AND already on the sequence clock → the waveform only has to drop the
    // tiles over [s0,s1] instead of the whole canvas.
    commitEdit({op:"redact",clock:"seq",track,s0:s0,s1:s1},params,ok,{},{s0,s1}); }
  const clipNow=(id: string): KeptSegment | null => V.segs.find((x): x is KeptSegment=>x.type==="kept"&&x.tauId===id)||null;
  // After a spread made to clear a cut, the cut's own clip gets its edge back (lib/fst/spread-follow.ts):
  // a second write, its own History row.
  function followSpread(a: Extract<After, { kind: "follow-spread" }>, before: KeptSegment | null): unknown {
    const hear=function(){ if(a.listen) armResolveListen(asComp(a.listen.c0),asComp(a.listen.c1)); };
    const src=({sourceStart,sourceEnd}: KeptSegment)=>({sourceStart,sourceEnd}), now=a.own&&clipNow(a.own.tauId);
    const next=a.own&&before ? ownEdgeAfterSpread(a.own,src(before),now?src(now):null,a.d) : { fine:true as const };
    if("fine" in next){ hear(); return; }
    if("left" in next){ showHint("spread is in (+"+a.d.toFixed(2)+"s), but "+next.left,true); return; }
    return roundTrip("trim",{comp:V.comp,...next.trim}).then(function(r){ if(r.refused) return;
        showHint("spread (+"+a.d.toFixed(2)+"s)"+(next.trim.edge==="start" ? " and moved the clip's start onto "+a.second+"'s word" : " and moved the clip's end back to where it was")); hear(); }); }
  // Post-resolve confirmation listen for a crosstalk resolve (the widened band the Silence /
  // Redact row actions arm, produced here for the ops whose window has to be recomputed).
  // widen:true routes through aud-policy.widenSpan — edges ± AUD_ROLL, the exact span kept as
  // the bright core — so the first Space plays the seam in context.
  function armResolveListen(c0: CompT | null | undefined, c1: CompT | null | undefined){
    if(c0==null) return;
    const a=later(asComp(0),earlier(V.total,c0)), b=(c1!=null&&c1>c0)?later(asComp(0),earlier(V.total,c1)):a;
    exec("aud.arm",{c0:a,c1:b,source:"splice",widen:true});
    ensureVisible(a); draw(); drawSrc(); }
  // inverse of redact — bring back [s0,s1] (sequence time) of a silenced span on ONE track.
  function restoreTrack({label,track,s0,s1,okMsg}: RestoreTrackArg){ showHint("restoring "+label+"…");
    const params={comp:V.comp,track,s0:s0,s1:s1};
    const ok=okMsg||("restored "+label);
    // Optimistic (B1): restore is track-level — the inverse of redact (a gain:0 spacer shrinks,
    // the neighbouring audio grows back), changing the sequence audio → waveform refreshes on confirm.
    commitEdit({op:"restore",track,s0:s0,s1:s1},params,ok,{},{s0,s1}); }
  // After a filler cut, reseat the view at the SPLICE: everything left of the cut keeps its
  // comp time, so the seam sits exactly at the cut's pre-edit comp position. Park the playhead
  // there and select the clip just before it — the comp-locked source lane then frames the
  // seam, instead of drifting onto whatever shifted content landed under the old playhead
  // (the removed span's comp position no longer exists after the ripple).
  function reseatAtSeam(cutComp: CompT | null){
    if(cutComp==null) return;
    const t=later(asComp(0),earlier(V.total,cutComp));
    const i=segAtBiasAfter(later(asComp(0),plus(t,-0.01)));   // the clip ENDING at the seam (just before it)
    if(i>=0) V.sel=i;
    // Post-edit re-arm (docs/audition-design.md producer 3): arm the audition band ON the
    // splice — a point, which aud.arm widens to splice ± AUD_ROLL — so the first Space after
    // Remove is the confirmation listen. aud.arm parks the head at the band start. This runs after the
    // post-edit re-derive (optimistic: the 0 ms local apply; round-trip: once the page shows it),
    // and the seam's comp time is stable under the ripple (everything left of the cut keeps
    // its comp time) — never pre-edit numbers.
    exec("aud.arm",{c0:t,c1:t,source:"splice"});
    ensureVisible(t);
    draw(); drawSrc(); }
  // One console line per edit made here: "match" is the expected end, a live proof that the page and the
  // server make the same document of it. window.__optimisticStats is the session's tally.
  const __optimisticStats: Record<string, number> = {applied:0,match:0,mismatch:0,dropped:0};
  function tally(op: string, what: string){ __optimisticStats[what]=(__optimisticStats[what]||0)+1; console.log("[optimistic] "+op+" "+what); }
  // Why this write goes through the server: on a big doc the whole difference between 0 ms and ~1 s, so the
  // reason must be one console line away, never a guess.
  function logSkip(op: string, why: string){ tally(op,"skipped"); console.log("[optimistic] "+op+" round-trip: "+why); }
  // Apply one edit here through the same builder and engine the server runs, on the document on screen: same
  // key order, same new ids, so the two hashes match. Shown at once; the page's sync state says when it is
  // sent. A track edit's tiles stay until the server has the audio (`confirmed`).
  function editHere<O extends WriteName>(op: O, edit: MadeHere, params: PageWrite<O>, okMsg: string, tell: Outcome = {}, touched?: Touched, undoes?: string){
    const id=++ids, on=shown(SY.page);
    let doc: ResolvedProject;
    try{ if(!on) throw new Error("no document"); doc=makeHere(on,edit,function(h){ return box?.docOf(h); }); }
    catch(err){ // the builder rejected it here — the server may differ, and says why
      logSkip(op,"builder: "+errText(err));
      if(box&&!box.state.up){ showHint(op+" not made: "+errText(err),true); tell.failed?.(); return; }
      tellRoundTrip(op,params,okMsg,tell); return; }
    __optimisticStats.applied++;
    let answer: EditConfirmed | null=null, kept: string | null=null;
    // It has a name, by which the server knows it for the same when it is asked for again: an answer that did
    // not come is asked for, not taken for a no.
    const ask=(base: number | null, left=TRIES): Promise<EditConfirmed>=>postEdit(WRITES[op].path as (typeof WRITES)[O]["path"],{baseSeq:base??undefined,id:PAGE_ID+":"+id,...params}).catch(function(err: unknown){
      if(left<=1||answeredBy(err)) throw err;
      showHint("no answer yet — asking again whether the "+op+" was made");
      return timedOut(err) ? ask(base,left-1) : new Promise(function(r){ setTimeout(r,ASK_AGAIN_MS); }).then(function(){ return ask(base,left-1); }); });
    const send=function(base: number | null){
      Promise.all([ask(base),hashDocAsync(doc.doc)]).then(function([r,ours]){
        answer=r; dispatch({ev:"made",id,seq:r.seq,hash:r.hash,ours,mended:!!r.mended,moved:!!r.moved}); },function(err: unknown){
        const status=err instanceof ApiError?err.status:undefined;
        const text=timedOut(err) ? "the server took over "+TRIES*GIVE_UP_MS/1000+"s to answer — this edit may still have been made: wait a few seconds, or reload, before making it again" : "edit didn’t apply ("+errText(err)+") — reverted";
        dispatch({ev:"refused",id,why:status===409||status===OTHER_PROJECT?"moved":status===422?"cannot":"failed",text,head:headOf(err)}); }); };
    out.set(id,{ send, failed:tell.failed, made:function(){ if(kept!==null){ answer=answers.get(kept)??null; answers.delete(kept); }
      showHint(okMsg+alsoMended(answer)+pvRecheckHint(op)); setEditDepths(answer);
      // Its History row comes after the relint, seconds later, and `avail` with it. An undo sent before that
      // waits for the row in the server's line, so there is one to have from now on.
      if(op!=="undo"&&op!=="redo") setEditDepths({avail:{undo:true,redo:SY.editAvail.redo}}); } });
    const changes: Touched=changesAudio(op) ? (touched??"all") : null;
    if(box&&on){
      kept=box.add({id,project:SY.page.project,op,edit,body:{...params},touched:changes,doc,on,says:{what:okMsg,comp:V.comp,at:placeOf(edit)},...(undoes===undefined?{}:{undoes})});
      if(!box.state.up) showHint(okMsg+" — saved when the connection is back");
    } else dispatch({ev:"edit",write:{id,op,doc,touched:changes}});
    if(tell.after) void drawn.then(function(){ tell.after?.(null); }); }
  // ↩ unresolve (edit-history slice 3): server-computed compensating edit for one
  // action-log entry. Round-trip only (the guard+builder consult the server's live head;
  // no client-side twin to run optimistically). The revert is an ordinary forward edit —
  // relint re-opens the finding, and ⌘Z undoes the revert itself.
  function doRevert(a: RevertArg){
    if(a?.run){ showHint("taking back "+(a.op||"the run")+"…");
      void roundTrip("revert",{comp:V.comp,run:a.run},function(did){ const left=did?.notUndone??[];
        return left.length ? "taken back, but for "+left.length+" of it: "+left[0].why : "taken back, all of it (⌘Z puts it back)"; }).then(function(r){ if(r.refused) a.failed?.(); });
      return; }
    if(!a||!a.id){ showHint("no revert handle on this row",true); return; }
    showHint("reverting "+(a.op||"edit")+"…");
    void roundTrip("revert",{comp:V.comp,id:a.id},"reverted — the finding re-opens (⌘Z undoes the revert)").then(function(r){ if(r.refused) a.failed?.(); }); }
  function doRemovePool({pool,n,conf}: RemovePoolArg){ showHint("removing "+n+" fillers…");
    void roundTrip("remove-pool",{comp:V.comp,pool,conf},function(did){
      return "removed "+(did?.removed??"the")+" fillers ("+(did?.seconds!=null?did.seconds.toFixed(1):"?")+"s) — one undo reverts the batch"; }); }
  // persist / retract a dismissal for this finding (rule + speaker + source span). The row
  // stays in LINT with its ignored flag flipped — it moves between the live chips and the
  // "ignored" chip rather than vanishing, so it can always be un-ignored in the UI.
  /** One dismissal for each finding the row stands for (lib/fst/cut-rows.ts). */
  /** Tell the server of the rows set aside while it was away, one after the other. Twice is as good as once. */
  function sendNotes(){ const n=notes[0]; if(!n||telling||n.body.projectId!==SY.page.project) return; telling=true;
    const over=function(){ telling=false; notes.shift(); void keepNote.drop(n.id).catch(()=>{}); if(notes.length) sendNotes(); else loadLint(); badge?.paint(); };
    apiPost(n.on?"/ignore":"/unignore",n.body,GIVE_UP_MS).then(function(){ over(); box?.alive(); },function(err: unknown){
      if(answeredBy(err)){ over(); showHint("ignore failed: "+errText(err),true); return; }
      telling=false; box?.cut(); }); }
  function noteIgnore(on: boolean, body: Note["body"]){ const n: Note={id:PAGE_ID+":i"+(++ids),tab:tabName(),on,body}; notes.push(n); return keepNote.put(n).catch(()=>{}); }
  function doIgnore({i,on,done}: IgnoreArg){
    const bodies: IgnoreBody[]=[];
    for(const r of i.mark?[]:reasons(i)){ const body=ignoreBody(r,PANEL); if("refused" in body){ showHint(body.why,true); return; } bodies.push(body); }
    bodies.reduce<Promise<unknown>>((sent,b)=>sent.then(()=>{ const body={...b,comp:V.comp,projectId:SY.page.project};
        if(box&&(!box.state.up||notes.length)) return noteIgnore(on,body);
        return apiPost(on?"/ignore":"/unignore",body,box?GIVE_UP_MS:undefined).catch(function(err: unknown){ if(!box||answeredBy(err)) throw err; box.cut(); return noteIgnore(on,body); }); }),Promise.resolve())
      .then(function(){ for(const r of reasons(i)) setIgnored(r,on); PR.ignored+=on?1:-1;
        showHint(on?"ignored — it is under Done":"unignored — back in the list"); buildChips(); renderProbs(); rowChanged(); done?.(); })
      .catch(function(err){ showHint("ignore failed: "+err.message,true); }); }
  // ── ⌘Z audition symmetry (docs/audition-design.md producer 3) ─────────────────────
  // After an undo/redo's refresh lands, re-arm the audition range around the region that
  // CHANGED — the restored material on undo, the re-removed splice on redo — so
  // reject-and-reconsider is as fluid as accept-and-continue. The span computation (the
  // before/after interval diff — kept comp intervals + refClips lane spans, mapped through
  // the shared splice rule) lives PURE in client/aud-rearm.ts (unit-tested there); this
  // wrapper only actuates: arm, keep in view, repaint.
  function rearmChanged(before: ViewSegment[], beforeClips: Record<string,[SeqT,SeqT][][]>){
    const span=rearmSpan(V.segs,V.refClips,before,beforeClips);
    if(!span) return;   // nothing mappable changed in this comp — keep whatever range is armed
    const [c0,c1]=span;
    exec("aud.arm",{c0:c0,c1:c1,source:"zundo"});
    ensureVisible(later(asComp(0),earlier(V.total,between(c0,c1))));
    draw(); drawSrc(); }
  // ⌘Z / ⌘⇧Z — one body, because they differ only in direction. Both take the OPTIMISTIC path
  // when the server has advertised a plan for the head we are actually holding.
  //
  // Undo is a forward compensating edit (computeRevert), not a snapshot pop, so it is
  // optimistic-eligible on exactly the terms every other op is: same builder both sides, same
  // deterministic ids, same whole-document hash tripwire. The one asymmetry is WHO builds it —
  // computeRevert reaches resolved.ts, labels.ts and audio-energy.ts, so it can't be bundled for
  // the browser — which is why the plan arrives with `avail` instead of being computed here. It
  // is used only while `planSeq` still names the head this client holds; a keypress against a
  // moved head round-trips, as does a plan the server refused to compute or judged too big.
  function doUndoRedo(dir: "undo"|"redo"){
    if(dir==="undo"?!SY.editAvail.undo&&SY.page.at!=="ahead"&&!mine():!SY.editAvail.redo&&!canRedo()) return;
    showHint(dir==="undo"?"undoing…":"redoing…");
    // pre-undo layout + lane spans for the ⌘Z re-arm diff (a redraw replaces both wholesale,
    // so holding the references keeps the pre-undo values)
    const before=V.segs.slice(), beforeClips=V.refClips;
    PR.pendingCleared.clear(); PR.recheck=true;
    const okMsg=dir==="undo"?"undone":"redone";
    const tell: Outcome={ after:function(){ rearmChanged(before,beforeClips); }, failed:function(){ PR.recheck=false; renderProbs(); } };
    if(box&&!SY.frozen&&(dir==="undo"?undoMine(okMsg,tell):redoMine(okMsg,tell))) return;
    const got=planFor(SY.page,dir==="undo"?SY.undoPlan:SY.redoPlan,SY.planSeq);
    if("plan" in got && !SY.frozen && SY.optimistic[dir]){ editHere(dir,{op:dir,edits:got.plan},{},okMsg,tell); return; }
    logSkip(dir,"wait" in got ? got.wait : SY.frozen ? "write-frozen" : "op disabled for the session");
    void roundTrip(dir,{}).then(function(r){ if(r.refused){ tell.failed?.(); return; } showHint(okMsg); tell.after?.(r.did); }); }
  /** The newest edit of this page that is not saved yet, which it can take back by itself. */
  const mine=()=>box?.last(SY.page.project)??null;
  /** What was taken back here, to be made again: good while what is on the screen is what that left. */
  const redos: { was: Kept<MadeHere>; undo: string | null; on: ResolvedProject | null }[]=[];
  const canRedo=()=>redos.length>0&&redos[redos.length-1].on===shown(SY.page);
  function undoMine(okMsg: string, tell: Outcome): boolean {
    const last=mine(), was=box?.kept.find((k)=>k.id===last?.id);
    if(!box||!last||!was||whyNotNow(SY.page,true)!==null) return false;
    if(last.sent&&last.base===""){ void box.stored().then(doUndo); return true; }   // sent a moment ago, and not hashed yet
    let undo: string | null=null;
    if(!last.sent&&box.takeOff(last.id)){ showHint(okMsg); if(tell.after) void drawn.then(function(){ tell.after?.(null); }); }
    else {
      const before=box.kept.length;
      editHere("undo",{op:"undo",to:last.base},{},okMsg,tell,undefined,last.id);
      if(box.kept.length===before) return true;   // it went another way, or was refused, and said so
      undo=box.kept[before].id; }
    if(was.op!=="undo"&&was.op!=="redo") redos.push({was,undo,on:shown(SY.page)});
    setEditDepths();
    return true; }
  function redoMine(okMsg: string, tell: Outcome): boolean {
    if(!box||!canRedo()||whyNotNow(SY.page,true)!==null) return false;
    const r=redos.pop();
    if(!r) return false;
    if(r.undo!==null&&box.takeOff(r.undo)){ showHint(okMsg); if(tell.after) void drawn.then(function(){ tell.after?.(null); }); }
    else editHere(r.was.op,r.was.edit,r.was.body as never,r.was.says.what,tell,r.was.touched??undefined);
    const next=redos[redos.length-1];
    if(next) next.on=shown(SY.page);   // the same timeline as the one it was taken back from, made anew
    setEditDepths();
    return true; }
  function doUndo(){ doUndoRedo("undo"); }
  // Stays a cheap silent no-op when there is nothing to redo — ⌘⇧Z is a keystroke, not a request.
  function doRedo(){ doUndoRedo("redo"); }

  // The controller is widget-neutral (no canvas), but it registers ALL edit.* commands + sel.
  // deleteOrSilence through the standard Widget interface, and its mount() wires the edit chrome
  // (the undo/redo buttons + the boot edit-badge/depths) — moved VERBATIM from main.ts boot.
  const widget: Widget = {
    id: "edits",
    mount(){
      A("#undoBtn").onclick=doUndo;
      A("#redoBtn").onclick=doRedo;
      if(EDIT){ const eb=A("#editbadge"); if(eb)eb.style.display="inline-block"; setEditDepths(); }
    },
    commands: [
      // edit.trim — the trim COMMIT (fold's winDragUp dispatches it). arg = {tauId,edge,
      // toSrcTime,orig,speed} (TrimArg); the direction and the words come from trimCommand.
      { id:"edit.trim", run(arg){ run({...trimCommand(arg,V.comp),after:{kind:"reseat",...arg.listen}}); } },
      { id:"edit.space", run:setSpace },
      { id:"edit.music", run:music },
      { id:"edit.split", run:split },
      // edit.trimToHead — [ and ]: a delete of that stretch, so the view sits on the splice with a listen armed.
      { id:"edit.trimToHead", run(edge){ if(!EDIT||SY.frozen) return; const span=headSpan(V.segs,PB.headC,edge);
        if(typeof span==="string"){ showHint(span,true); return; } deleteRange(...span); } },
      // edit.row — a Problems row's action, already planned (widgets/problems.ts act).
      { id:"edit.row", run(arg){ run(arg.cmd,arg.failed); } },
      // edit.redactTrack — the source-panel cut-line drag (sequence/x-axis time).
      { id:"edit.redactTrack", run(arg){ redactTrack(arg); } },
      // edit.restoreTrack — the inverse: the source-lane edge-drag INTO a removed band brings audio back.
      { id:"edit.restoreTrack", run(arg){ restoreTrack(arg); } },
      // Batch remove. Ids only — one History row, one undo. It used to be excluded from the
      // optimistic path on the reasoning that "a many-clip transform belongs to the
      // authoritative apply"; the eligibility harness (test/fst-optimistic-cases.ts) puts
      // that to the test instead of taking it on faith, and remove-taus passes: the share
      // path is byte-identical to the clone path and two independent applies agree on the
      // document hash. Comp-level, so the peak tiles survive (edit-effects.ts).
      { id:"edit.removeSliverAll", run(arg){
          const ids=arg.tauIds; if(!ids||!ids.length) return;
          showHint("removing "+ids.length+" clips…");
          const okMsg="removed "+ids.length+" clips — one undo restores them";
          commitEdit({op:"remove-taus",comp:V.comp,tauIds:ids},{comp:V.comp,tauIds:ids},okMsg); } },
      // Resolve slivers: the server plans and applies every open sliver in the comp (absorb /
      // delete stub / dismiss silence) as ONE commit. Round-trip only — the plan reads the
      // labeling, which lives server-side.
      { id:"edit.resolveSlivers", run(){
          showHint("resolving slivers…");
          void roundTrip("resolve-slivers",{comp:V.comp},function(did){ const v=did?.slivers;
            return v?("slivers: "+v.absorbed+" absorbed · "+v.deleted+" deleted · "+v.kept+" kept"+(v.listen?" · "+v.listen+" left to listen":"")+" — one undo"):"slivers resolved"; }); } },
      // Trim silences — the batch of every un-dismissed tau-silence row in the comp, one commit.
      { id:"edit.trimSilence", run(){
          showHint("trimming silences…");
          void roundTrip("trim-silence",{comp:V.comp,scope:"all"},function(did){ const v=did?.silence;
            return v?("silences: "+v.applied+" cut · "+v.saved.toFixed(1)+"s removed — one undo"):"silences trimmed"; }); } },
      // The Repair of the notice at the top: every repair the project's own damage has, as one write.
      { id:"edit.repair", run(){
          showHint("repairing…");
          void roundTrip("repair",{comp:V.comp},function(did){ return "repaired: "+(did?.mended??[]).join(", ")+" — one undo"; }); } },
      { id:"edit.ignore", run(arg){ doIgnore(arg); } },
      { id:"edit.undo", run(){ doUndo(); } },
      // edit.redo/edit.deleteSel/edit.silenceSel — no surface exec's them today (redo rides #redoBtn, delete/silence ride sel.deleteOrSilence), but
      // registering them makes every edit reachable by id from the widget-neutral table.
      { id:"edit.redo", run(){ doRedo(); } },
      { id:"edit.deleteSel", run(){ doDeleteSel(); } },
      { id:"edit.silenceSel", run(){ doSilenceSel(); } },
      { id:"edit.removePool", run(arg){ doRemovePool(arg); } },
      // edit.revert — ↩ on a resolved row (problems widget): unresolve one entry out of order.
      { id:"edit.revert", run(arg){ doRevert(arg); } },
      // Delete/Backspace on a selection, or the selbar buttons: fold selection deletes, lane
      // selection silences. The foldSel-vs-laneSel choice stays inside the body (it is the action,
      // not a guard). sel.clear lives in fold.
      { id:"sel.deleteOrSilence", run(){ if(SEL.foldSel)doDeleteSel(); else doSilenceSel(); } },
      // Remove the ONE selected clip. Rather than a second delete path, this seats the
      // marquee on the clip's own span and runs the SAME doDeleteSel the marquee button uses —
      // so the optimistic apply, the reseat and the History row are identical. delete-range
      // drops a fully-covered tau outright, so the clip goes and everything after slides down.
      // Delete the selected fold clip whole. `tauId` names the clip the button was DRAWN
      // for; V.sel is only an index into V.segs, and that list is rebuilt on every refresh,
      // so an index alone can come to mean a different clip than the one highlighted when
      // the button appeared. Re-resolving by id makes the button delete what it says it
      // will, or nothing — same contract as edit.removeSliver. Falls back to the index only
      // when the segment carries no id (nothing else to go on), and still re-reads live
      // geometry either way, so no stale span is ever sent.
      { id:"edit.removeClip", run(arg){
          const gap=arg?.tauId?spaceNow(V.segs,{gap:arg.tauId}):null;   // a space is a clip too, with nothing of its own to delete a range of
          if(gap){ V.pick=null; setSpace({at:{gap:gap.tauId},was:gap.outEnd-gap.outStart,seconds:0}); return; }
          const g=arg?.tauId?V.segs.find(s=>s.type==="kept"&&s.tauId===arg.tauId):V.segs[V.sel];
          if(!g?.playable||!(g.outEnd>g.outStart)){
            showHint("that clip is no longer in the timeline",true); V.sel=-1; return; }
          V.sel=-1; V.pick=null; SEL.edge=null;
          deleteRange(g.outStart,g.outEnd); } },
    ],
  };
  return { widget, setEditDepths, setHealth, queueRow, waits, drawn: function(){ return drawn; }, optimisticStats: __optimisticStats };
}
