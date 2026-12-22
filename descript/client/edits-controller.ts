// client/edits-controller.ts — the edit surface.
//
// NOT a widget: it owns no canvas and no DOM lane. It is widget-neutral by design — any surface
// (the Problems panel, the source lane's edge-drag, the fold lane's trim/marquee, the keyboard)
// invokes an edit through the command table, which is what keeps that table honest. The only DOM
// it touches is the edit surface's OWN status chrome: the #hint status line (editMsg), the
// #tripwarn/#mergewarn banners (tripwireBanner / the merge-resync warning), and the #editbadge +
// #undoBtn/#redoBtn enabled state (setEditDepths + the button wiring at mount). Those move with the
// functions because they ARE the edit surface's readouts — no other module writes them.
//
// It sends writes; it does not work out what a Problems row's write is. That is lib/fst/row-command.ts,
// which the panel calls so a refusal leaves the row alone, and which hands over a finished command
// (edit.row, `run` below). What is here: the POSTs, the round trip and its refusal, the optimistic
// driver (optimisticEdit + confirm / drop / resync), the write freeze, undo/redo, and the edits that
// start from a selection rather than a row.
//
// Commands: edit.* and sel.deleteOrSilence (the foldSel-vs-laneSel choice stays inside the body — it
// is the action, not a guard); arg shapes in registry.ts. edit.redo/edit.deleteSel/edit.silenceSel
// have no exec caller today; they exist so any surface can invoke them.
//
// Inbound (main.ts calls these via the returned object): the SSE handlers call
// setEditDepths/setHealth/editMsg/autoRefresh/dropOptimismAndResync; the boot editbadge+depths and
// the #undoBtn/#redoBtn wiring run in the widget's mount(); queueRow rides into createProblems and
// editMsg into createPreviewAB; window.__optimisticStats stays assigned FROM main.ts off the exported
// `optimisticStats` object (same reference → hook shape byte-identical). onOptimisticConfirm/Dropped,
// applyFreeze, logConfirm, tripwireBanner, reseatAtSeam, run and the do-family are controller-internal.
//
// Outbound (via the typed `deps`): loadSegs/loadDoc (autoRefresh + the optimistic rollbacks re-derive
// through them), renderWarnings (the merge banner), opInvalidatesPeaks (the comp-vs-track peak-drop
// decision — stays in main.ts's SSE section), the EDIT flag, the fold forwarders clearSel/draw/
// drawSrc/segAtBiasAfter/ensureVisible, the transport methods startAt/dropAudioWindows, the source-
// lane laneInfo getter, the problems methods renderProbs/buildChips, and the preview pvRecheckHint.
// peaksInvalidate is imported directly (shared with main.ts's loadSegs).
//
// This module joins the STRICT tsconfig program (client/tsconfig.check.json). Server calls go
// through client/api.ts, so request bodies and replies are typed by the route contract
// (lib/fst/routes.ts); command args are typed by registry.ts CommandArgs.

import { store, type SegLike, type FindingRowLike } from "./store.js";
import { canApplyOptimistically, optimisticSkipReason, applyLocalEdit, finalizePendingHash, confirmPending, rollbackPending, isPending, type EditBuilder } from "./apply.js";
import { buildFstEdits, buildCompRangeDeleteEdits, type CompRangeDeleteSpec, type FstEdit, type TrackRedactRangeSpec } from "../lib/fst/edits.js";
import { trackSilenceEdits } from "../lib/fst/silence-preview.js";
import { isWriteOf, type WriteName } from "../lib/fst/write-request.js";
import { invalidate as peaksInvalidate, type InvalidationLevel } from "./peaks.js";
import { fmt } from "./util.js";
import { asComp, asRef, asTrack, type RefT, type SeqT } from "./time.js";
import { rearmSpan } from "./aud-rearm.js";
import { seamCompForCut } from "../lib/fst/cut-seam.js";
import { deleteCommand, ignoreBody, trimCommand, type After, type RowCommand } from "../lib/fst/row-command.js";
import { PANEL } from "../lib/fst/row-policy.js";
import { WRITES, type WriteBody } from "../lib/fst/write-path.js";
import { exec, type RevertArg, type Widget } from "./registry.js";
import type { ResolvedProject } from "../lib/types.js";
import type { EditAvail, EditCommon, EditConfirmed, EditPath, EditQueued, EditReply, LastWrite, RouteBody, RouteResponse } from "../lib/fst/routes.js";
import { A } from "./dom.js";
import { apiGet, apiPost, ApiError } from "./api.js";
import type { TrackRefId } from "../lib/id-types.js";

export interface EditsDeps {
  /** re-derive the current comp view (quiet = post-edit, place-preserving) — main.ts, stays there */
  loadSegs: (quiet?: boolean) => Promise<unknown>;
  /** GET /doc → resolveProject → store — main.ts, stays there */
  loadDoc: () => Promise<unknown>;
  /** render the amber merge-desync banner list (main.ts renderWarnings) */
  renderWarnings: (list: { message: string }[]) => void;
  /** true = this op drops source-clock peak tiles (main.ts SSE section) */
  opInvalidatesPeaks: (op: unknown) => boolean;
  /** --allow-write is on (main.ts EDIT = ALLOWWRITE); fixed at boot */
  EDIT: boolean;
  /** clear both lanes' marquee (fold forwarder) */
  clearSel: () => void;
  /** DIRECT fold repaint (fold forwarder) */
  draw: () => void;
  /** source-lane repaint (fold forwarder → sourceLane) */
  drawSrc: () => void;
  /** the clip ending at/just before comp-time t (fold forwarder) */
  segAtBiasAfter: (t: number) => number;
  /** scroll only if comp-time t is off-screen (fold forwarder) */
  ensureVisible: (t: number) => void;
  /** seek + play the comp transport at comp-time c (transport) */
  startAt: (c: number) => void;
  /** drop BOTH cached audio windows, returning the resume point (transport) */
  dropAudioWindows: () => { wasPlaying: boolean; resumeAt: number };
  /** re-render the Problems table body (problems widget) */
  renderProbs: () => void;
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
  /** hint on the #hint line; bad=true recolours it red (SSE + passed into preview) */
  editMsg: (msg: string, bad?: boolean) => void;
  /** fold a server payload's undo/redo state into the toolbar (SSE + boot + every write reply):
   *  `avail` (log-derived) gates the buttons, `undo` is the snapshot stack depth kept for
   *  diagnostics. Either may be absent; a call with neither just repaints from current state. */
  setEditDepths: (d?: EditDepthsIn | EditQueued | null) => void;
  /** Descript-session health → the write freeze (SSE) */
  setHealth: (h: { ok?: boolean; reason?: string } | null | undefined) => void;
  /** eventually-consistent post-edit refresh (SSE pokes drive it) */
  autoRefresh: () => Promise<unknown>;
  /** drop all pending optimism + resync to server truth (SSE head-moved) */
  dropOptimismAndResync: (msg: string) => Promise<void>;
  /** mark a row queued + disable its buttons while an edit is in flight (into problems) */
  queueRow: (tr: HTMLElement | null) => void;
  /** the session optimistic-confirm tally, exposed on window from main.ts */
  optimisticStats: Record<string, number>;
}

/** The edits this client can make itself, with the builder the server runs: `op` is the write's
 *  name, the rest is what the builder takes. */
type LocalEdit =
  | Extract<FstEdit, { op: "trim" | "cut" | "redact" | "restore" | "remove-taus" }>
  | ({ op: "delete-range" } & CompRangeDeleteSpec)
  | ({ op: "silence-range" } & TrackRedactRangeSpec);
function buildLocal(w: ResolvedProject, e: LocalEdit): ReturnType<EditBuilder> {
  if(e.op==="delete-range") return buildCompRangeDeleteEdits(w,e);
  if(e.op==="silence-range") return trackSilenceEdits(w,e);   // the call the lane's preview reads back (silence-preview.ts)
  return buildFstEdits(w,e);
}

export function createEditsController(deps: EditsDeps): EditsController {
  const { loadSegs, loadDoc, renderWarnings, opInvalidatesPeaks, EDIT,
    clearSel, draw, drawSrc, segAtBiasAfter, ensureVisible,
    startAt, dropAudioWindows, renderProbs, buildChips, pvRecheckHint } = deps;
  const SY = store.state.sync;
  const V = store.state.view;
  const PB = store.state.playback;
  const PR = store.state.problems;
  const SEL = store.state.selection;

  type StampedPath = EditPath | "/ignore" | "/unignore";
  function postJSON<P extends StampedPath>(path: P, body: RouteBody<P> & { comp?: string }): Promise<RouteResponse<P>> {
    // Stamp every edit with the comp being worked on: the action log scopes each
    // History row to it (track-level ops carry no comp of their own otherwise).
    const stamp=body.comp===undefined&&(path.indexOf("/edit/")===0||path==="/ignore");
    return apiPost(path,stamp?{...body,comp:V.comp}:body); }
  // Optimistic-write POST (Chunk 2): on a non-2xx it rejects with an ApiError carrying the status
  // + parsed body (a 409 head-moved reply carries {seq,hash}) so the caller can drop pending
  // optimism and refetch, instead of only seeing an error string. A body with baseSeq is answered
  // after apply with the new head; anything else here is a server that did not take the write as
  // optimistic.
  function postEdit<P extends EditPath>(path: P, body: RouteBody<P> & EditCommon): Promise<EditConfirmed> {
    const stamp=body.comp===undefined&&path.indexOf("/edit/")===0; // same working-comp stamp as postJSON
    return apiPost(path,stamp?{...body,comp:V.comp}:body).then(function(d: EditReply){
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
  function editMsg(msg: string, bad?: boolean){ const h=A("#hint"); if(!h)return; h.style.color=bad?"#ff6b6b":"#7fd6a0"; h.textContent=msg;
    if(!bad) setTimeout(function(){ if(h.textContent===msg){h.textContent="";h.style.color="";} },3500); }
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
    if(ub){ ub.style.display="inline-block"; ub.disabled=!SY.editAvail.undo; }
    if(rb){ rb.style.display="inline-block"; rb.disabled=!SY.editAvail.redo; } }
  // Eventually-consistent refresh. The edit already committed server-side; the relint runs
  // in the background. The SSE `applied` poke (not a poll) drives autoRefresh, which pulls the
  // fresh composition + lint. The ↻ button shows progress and flips back when ready.
  // The loaded audio windows (comp playback + source-panel play) are pre-edit renders —
  // without dropping them, play after an edit reuses the stale blob and the removed audio
  // still sounds (and comp times have shifted under the edit anyway).
  // dropAudioWindows moved into widgets/transport.ts — it owns the `media` holder.
  // main.ts drives it through the exported method (transport.dropAudioWindows, aliased below).
  // Descript-session health: while the server can't persist (JWT expired / app
  // closed) it 503s all writes — mirror that here by disabling the edit
  // affordances, so the freeze is visible BEFORE a click. Ignore buttons stay
  // live (they're local review state, no Descript involved). An idle poll keeps
  // the verdict current even when no edits are flowing.
  // Descript-session health + server-merge freeze. Writes gate on an effective SY.frozen
  // flag (toggles body.frozen + the #fold/#src mousedown guards) fed by two independent
  // causes: health.ok===false (the Descript session can't persist) and SY.mergeFrozen (an SSE
  // head-moved landed — resynced to server truth but write-frozen until consistent again).
  // SY.frozen (effective) / SY.healthFrozen / SY.mergeFrozen (the two causes) live in store.state.sync.
  // head-moved pokes THIS tab caused via its own /load or /reload (SY.selfHeadMoves). The server
  // broadcasts head-moved to ALL /events clients and can't tell the originating tab apart (the /load
  // HTTP request and the SSE socket are separate connections), so a single-tab project switch
  // would otherwise raise a false "another tab moved the project" merge alarm on itself. We
  // count our own switches and swallow exactly that many head-moved frames.
  function applyFreeze(){ const f=SY.healthFrozen||SY.mergeFrozen; if(f===SY.frozen) return; SY.frozen=f;
    document.body.classList.toggle("frozen",f); }
  function setHealth(h: { ok?: boolean; reason?: string } | null | undefined){ if(!h||!EDIT) return; const was=SY.healthFrozen; SY.healthFrozen=(h.ok===false);
    if(SY.healthFrozen===was) return; applyFreeze();
    editMsg(SY.healthFrozen?"editing frozen — "+(h.reason||"Descript session unavailable")
            :"Descript session back — editing re-enabled",SY.healthFrozen); }
  /** How much of the waveform cache `opType` invalidates. A span only when THIS op is the one
   *  that recorded it (SY.pendingPeakSpan is op-tagged, so a stale span from an earlier edit
   *  can never be applied to a different one); "all" otherwise, which is every op whose extent
   *  we can't prove — spread changes length, undo/redo replay something we didn't build. The
   *  span is consumed here: one write, one narrowing. */
  function peakLevelFor(opType: string): InvalidationLevel {
    const p=SY.pendingPeakSpan; SY.pendingPeakSpan=null;
    return p&&p.op===opType ? {s0:p.s0,s1:p.s1} : "all"; }
  function queueRow(tr: HTMLElement | null){ if(!tr)return; tr.classList.add("queued");
    tr.querySelectorAll("button").forEach(function(x){ x.disabled=true; }); }
  // Poke-driven view refresh (SSE `applied`, migration-research/12 A3) — replaces the
  // /edit-state poll + the two-phase reconcile + the settled watcher. The edit already
  // committed server-side; the applied poke says the in-memory head advanced, so refetch
  // /doc, re-derive, relint. No client polling. Coalesced: overlapping pokes fold into ONE
  // trailing pass (loadDoc always fetches the current head, so a single pass catches up to
  // the newest seq). Mid-listen the PLAYING window is left alone (a pre-edit render) and just
  // marked stale; pause or any window reload drops it.
  // SY.audioStale / SY.refreshing / SY.refreshAgain live in store.state.sync.
  // The in-flight refresh chain. autoRefresh COALESCES overlapping calls; the coalesced
  // branch returns THIS chain (not an instant resolve), so every awaiter — the ⌘Z re-arm,
  // dropOptimismAndResync's un-freeze — resolves only when the refresh (including its
  // trailing rerun, which the chain's recursive tail extends into) has actually settled.
  let refreshInFlight: Promise<unknown> | null = null;
  function autoRefresh(): Promise<unknown> {
    if(SY.refreshing){ SY.refreshAgain=true; return refreshInFlight||Promise.resolve(); }
    SY.refreshing=true;
    const rb=A("#relintBtn"); if(rb){ rb.disabled=true; rb.textContent="↻ refreshing…"; }
    clearSel();   // any structural change invalidates a marquee's times
    let p={wasPlaying:false,resumeAt:0};
    if(PB.playing||PB.srcPlaying) SY.audioStale=true; else p=dropAudioWindows();
    refreshInFlight = loadDoc().then(function(){ return loadSegs(true); })
      .then(function(v){ if(p.wasPlaying) startAt(Math.min(V.total,p.resumeAt)); return v; })
      // the view on screen is now older than the document: say so, the ↻ button retries
      .catch(function(err){ editMsg("refresh failed: "+(err instanceof Error?err.message:String(err))+" — the view may be stale",true); })
      .then(function(){ if(rb){ rb.disabled=false; rb.textContent="↻ refresh"; }
        SY.refreshing=false; if(SY.refreshAgain){ SY.refreshAgain=false; return autoRefresh(); } });
    return refreshInFlight; }
  // Deterministic own-write refresh. A round-trip write POST answers {queued:true} at
  // ENQUEUE — the visual update used to ride solely on the SSE `applied` poke, so one
  // swallowed/dropped frame left the UI silently stale (the "undo did nothing / remove
  // didn't repaint" class). GET /edit-state awaits the server's applied barrier, then one
  // coalesced autoRefresh pulls truth. The poke doubling this is folded by `refreshing`.
  // It also carries the ANSWER. A queued write is answered {queued:true} at enqueue, so the POST
  // resolving says only "accepted" — a write that then REFUSED (⌘Z on a row the document has moved
  // under: "can't re-cut this span…") left the caller on its success path, so a refused undo said
  // "undone" and changed nothing. /edit-state's `last` is where the server reports that outcome;
  // read it here, once, for every round-trip op rather than in each do-function. Matched on the
  // write's name (isWriteOf: a spread's label carries its speakers, a revert's the op it reversed)
  // because `last` is the last write GLOBALLY — another tab's or the CLI's failure is not ours.
  // Resolves with whether it was refused, so a caller that reports success afterwards
  // (doUndo/doRedo) can stay quiet instead of overwriting the reason with "undone", and with what
  // the server says the write did. `okOf` words that for the status line.
  function awaitAppliedRefresh(op: WriteName, okOf?: (did: LastWrite | null) => string): Promise<{ refused: boolean; did: LastWrite | null }> {
    let refused = false, did: LastWrite | null = null;
    return apiGet("/edit-state").catch(function(){ return null; })
      .then(function(d){ if(d) setEditDepths(d);
        const last = d && d.last;
        if(last && last.ok===false && isWriteOf(last.op,op) && last.error){ refused = true; editMsg(op+" refused: "+String(last.error),true); }
        else { did = last && isWriteOf(last.op,op) ? last : null; if(okOf) editMsg(okOf(did)); }
        if(opInvalidatesPeaks(op)) SY.pendingPeakInvalidate=true;
        // Drop a span this op didn't record, so loadSegs can't narrow on someone else's numbers.
        if(SY.pendingPeakSpan&&SY.pendingPeakSpan.op!==op) SY.pendingPeakSpan=null;
        return autoRefresh(); })
      .then(function(){ return { refused, did }; }); }
  function writeFailed(op: WriteName){ return function(err: unknown){ editMsg(WRITES[op].fail+": "+errText(err),true); }; }
  // Post a write and wait for it to be applied: `okMsg` shows once it is accepted (or, as a function
  // of what the write did, once it is applied), and a refusal replaces it. Rejects when the POST
  // itself failed.
  function roundTrip<O extends WriteName>(op: O, body: WriteBody<O>, okMsg?: string | ((did: LastWrite | null) => string)): Promise<{ refused: boolean; did: LastWrite | null }> {
    return postJSON(WRITES[op].path as (typeof WRITES)[O]["path"],body)
      .then(function(rs){ if(typeof okMsg==="string") editMsg(okMsg); setEditDepths(rs); return awaitAppliedRefresh(op,typeof okMsg==="function"?okMsg:undefined); }); }
  /** What an edit's caller is told: `after` once it is on the timeline, `failed` when it did not happen. */
  interface Outcome { after?: (did: LastWrite | null) => unknown; failed?: () => void }
  function tellRoundTrip<O extends WriteName>(op: O, body: WriteBody<O>, okMsg: string, tell: Outcome){
    roundTrip(op,body,okMsg).then(function(r){ return r.refused ? tell.failed?.() : tell.after?.(r.did); })
      .catch(function(err){ writeFailed(op)(err); tell.failed?.(); }); }
  // Make an edit this client can build itself: applied here at 0 ms and confirmed by hash, or by
  // round trip when it can't be (frozen, switched off, another in flight). `after` runs on the
  // edited timeline either way — optimistic: after loadSegs(true)'s microtask re-derive.
  function commitEdit<E extends LocalEdit>(edit: E, body: WriteBody<E["op"]>, okMsg: string, tell: Outcome = {}){
    const op: E["op"]=edit.op;
    if(!SY.frozen && canApplyOptimistically(op)){
      optimisticEdit(op,function(w){ return buildLocal(w,edit); },edit,body,okMsg,tell);
      return; }
    logSkip(op);
    tellRoundTrip(op,body,okMsg,tell); }
  // Make a planned write (lib/fst/row-command.ts): a Problems row's action, a trim drag's commit or a
  // deleted range. The four this client can build itself go the optimistic way; the server owns the
  // rest — an absorb is two coupled edits, a merge re-derives its run, a spread moves everything after it.
  function run(c: RowCommand, failed?: () => void){
    editMsg(c.busy);
    const own=c.after.kind==="follow-spread"&&c.after.own ? clipNow(c.after.own.tauId) : null;
    const tell: Outcome={ failed, after:function(){ return landed(c.after,own); } };
    switch(c.write){
      case "trim": commitEdit({op:"trim",...c.body,toSrcTime:asRef(c.body.toSrcTime)},c.body,c.ok,tell); return;
      case "cut": commitEdit({op:"cut",...c.body,s0:asRef(c.body.s0),s1:asRef(c.body.s1)},c.body,c.ok,tell); return;
      case "delete-range": commitEdit({op:"delete-range",...c.body,t0:asComp(c.body.t0),t1:asComp(c.body.t1)},c.body,c.ok,tell); return;
      case "redact":   // that speaker's track time, a different axis from the waveform tiles': all of them drop
        SY.pendingPeakSpan=null;
        commitEdit({op:"redact",speaker:c.body.speaker,s0:asTrack(c.body.s0),s1:asTrack(c.body.s1),seqCoord:false},c.body,c.ok,tell); return;
      case "spread": case "merge": case "absorb": case "trim-silence": tellRoundTrip(c.write,c.body,c.ok,tell); } }
  /** What a planned write asked for once it is on the timeline. */
  function landed(a: After, own: SegLike | null): unknown {
    switch(a.kind){
      case "none": return;
      case "listen": armResolveListen(a.c0,a.c1); return;
      case "splice": reseatAtSeam(seamCompForCut(V.segs,a.s0,a.s1,a.sourceId)); return;
      case "reseat": reseatAtSeam(a.t); return;
      case "show": ensureVisible(a.t); draw(); drawSrc(); return;
      case "follow-spread": return followSpread(a,own); } }
  // ── marquee selection (both lanes) ──
  // The marquee family (SEL_MIN/xToCompC/clearSel/selMove/selUp/updateSelBar + the floating selbar
  // action bar + selBtn) moved into widgets/fold.ts. foldSel/laneSel live in SEL.* and
  // selDrag/foldSelGuard in IX.* (store slices) — unchanged. The selbar's delete/silence buttons
  // dispatch exec("sel.deleteOrSilence") (registered below → doDeleteSel/doSilenceSel). doDeleteSel/
  // doSilenceSel themselves:
  function doDeleteSel(){ if(!SEL.foldSel)return; const {t0,t1}=SEL.foldSel; deleteRange(t0,t1); }
  function deleteRange(t0: number, t1: number){ clearSel(); run(deleteCommand(t0,t1,V.comp)); }
  function doSilenceSel(){ if(!SEL.laneSel)return; const d=SEL.laneSel; clearSel();
    // Use the speaker FROZEN at marquee creation (SEL.laneSel.name), NOT laneInfo().names[d.lane]
    // re-resolved here — a #fold reseat repaints the source panel with a different lane set, so
    // commit-time resolution can silence the wrong track (see store.ts SelectionSlice.laneSel).
    const sp=d.name;
    editMsg("silencing "+sp+"…");
    // d.trackRef (the lane's track mediaRef id, frozen at marquee creation) is the stable
    // identity; sp is the display/fallback name.
    const params={speaker:sp,ref:d.trackRef??undefined,s0:d.s0,s1:d.s1};
    const okMsg="silenced "+sp+" "+fmt(d.s0)+"–"+fmt(d.s1)+" ("+(d.s1-d.s0).toFixed(2)+"s)";
    // Optimistic (B1): track-form delete-range (silence-range) is track-level — it silences a
    // sequence span on one lane, changing the sequence audio → the waveform refreshes on confirm.
    commitEdit({op:"silence-range",trackMediaRefId:params.ref,speaker:sp,s0:d.s0,s1:d.s1},params,okMsg); }
  // silence ONE track over [s0,s1]. coord="sequence" for the source-panel cut-line drag
  // (s0,s1 are sequence/x-axis time); the cut-sound mute row omits it (source time).
  function redactTrack(speaker: string, s0: RefT, s1: RefT, okMsg?: string, coord?: "sequence", ref?: TrackRefId){ editMsg("redacting "+speaker+"…");
    const params={speaker:speaker,ref:ref,s0:s0,s1:s1,coord:coord};
    // Length-preserving AND already on the sequence clock (only when coord="sequence" — the
    // mute row sends SOURCE time, which is a different axis from the tiles') → the
    // waveform only has to drop the tiles over [s0,s1] instead of the whole canvas.
    SY.pendingPeakSpan = coord==="sequence" ? {op:"redact",s0:s0,s1:s1} : null;
    const ok=okMsg||("redacted "+speaker);
    // Optimistic (B1): redact is track-level — it splits the track scene with a gain:0 spacer,
    // changing the sequence audio → the waveform refreshes on confirm. seqCoord mirrors the
    // server's coord:"sequence" (source-panel cut-line drag) vs source-time (mute row).
    // `ref` (the lane's track mediaRef id, frozen at gesture time) is the stable identity;
    // speaker is the display/fallback name (lint rows still send only the voice name).
    commitEdit({op:"redact",trackMediaRefId:ref,speaker:speaker,s0:s0,s1:s1,seqCoord:coord==="sequence"},params,ok); }
  const clipNow=(id: string): SegLike | null => V.segs.find(x=>x.tauId===id&&x.type==="kept"&&x.sourceStart!=null&&x.sourceEnd!=null)||null;
  // The other speaker's sound at a cut (tau-cut-sound row carrying `spreadOut`): a spread parts
  // the two speakers so their sound is no longer at the cut. At a clip's START their sound is the
  // tail of what came before, so they go first and the clip's own speaker moves after them; the
  // clip's start sits between the spread's two insertion points, so the spread alone stretches the
  // clip over the new gap and leaves their tail at its head, and the start then moves on by what
  // the clip grew, back onto its speaker's moved word. At a clip's END the clip's speaker goes
  // first and their sound moves on past the cut; if the clip stretched over the gap, its end moves
  // back by the same amount, to where it was. Two writes, two History rows; the second is only
  // made when the clip grew as the offer said (or, at an end, not at all): anything else is left
  // for a look.
  function followSpread(a: Extract<After, { kind: "follow-spread" }>, before: SegLike | null): unknown {
    const hear=function(){ if(a.listen) armResolveListen(a.listen.c0,a.listen.c1); };
    if(!a.own||!before){ hear(); return; }
    const {tauId,edge}=a.own, len0=before.sourceEnd!-before.sourceStart!, start0=before.sourceStart!;
    const after=clipNow(tauId);
    if(!after){ editMsg("spread is in, but the clip is gone from the timeline — its "+edge+" was NOT moved",true); return; }
    const grew=(after.sourceEnd!-after.sourceStart!)-len0;
    if(edge==="end"&&Math.abs(grew)<=0.005){ hear(); return; }
    if(Math.abs(grew-a.d)>0.06||Math.abs(after.sourceStart!-start0)>0.005){
      editMsg("spread is in (+"+a.d.toFixed(2)+"s), but the clip did not stretch as planned — its "+edge+" was NOT moved; look at it",true); return; }
    return roundTrip("trim",{comp:V.comp,tauId,edge,toSrcTime:edge==="start"?after.sourceStart!+grew:after.sourceEnd!-grew})
      .then(function(r){ if(r.refused) return;
        editMsg("spread (+"+a.d.toFixed(2)+"s)"+(edge==="start" ? " and moved the clip's start onto "+a.second+"'s word" : " and moved the clip's end back to where it was")); hear(); })
      .catch(writeFailed("trim")); }
  // Post-resolve confirmation listen for a crosstalk resolve (the widened band the Silence /
  // Redact row actions arm, produced here for the ops whose window has to be recomputed).
  // widen:true routes through aud-policy.widenSpan — edges ± AUD_ROLL, the exact span kept as
  // the bright core — so the first Space plays the seam in context.
  function armResolveListen(c0: number | null | undefined, c1: number | null | undefined){
    if(c0==null) return;
    const a=Math.max(0,Math.min(V.total,c0)), b=(c1!=null&&c1>c0)?Math.max(0,Math.min(V.total,c1)):a;
    exec("aud.arm",{c0:a,c1:b,source:"splice",widen:true});
    ensureVisible(a); draw(); drawSrc(); }
  // inverse of redact — bring back [s0,s1] (sequence time) of a silenced span on ONE track.
  function restoreTrack(speaker: string, s0: SeqT, s1: SeqT, okMsg?: string, ref?: TrackRefId){ editMsg("restoring "+speaker+"…");
    SY.pendingPeakSpan = {op:"restore",s0:s0,s1:s1};   // length-preserving, sequence clock — see redactTrack
    const params={speaker:speaker,ref:ref,s0:s0,s1:s1};
    const ok=okMsg||("restored "+speaker);
    // Optimistic (B1): restore is track-level — the inverse of redact (a gain:0 spacer shrinks,
    // the neighbouring audio grows back), changing the sequence audio → waveform refreshes on confirm.
    commitEdit({op:"restore",trackMediaRefId:ref,speaker:speaker,s0:s0,s1:s1},params,ok); }
  // After a filler cut, reseat the view at the SPLICE: everything left of the cut keeps its
  // comp time, so the seam sits exactly at the cut's pre-edit comp position. Park the playhead
  // there and select the clip just before it — the comp-locked source lane then frames the
  // seam, instead of drifting onto whatever shifted content landed under the old playhead
  // (the removed span's comp position no longer exists after the ripple).
  function reseatAtSeam(cutComp: number | null){
    if(cutComp==null) return;
    const t=Math.max(0,Math.min(V.total,cutComp));
    const i=segAtBiasAfter(Math.max(0,t-0.01));   // the clip ENDING at the seam (just before it)
    if(i>=0) V.sel=i;
    // Post-edit re-arm (docs/audition-design.md producer 3): arm the audition band ON the
    // splice — a point, which aud.arm widens to splice ± AUD_ROLL — so the first Space after
    // Remove is the confirmation listen. aud.arm parks the head at the band start. This runs after the
    // post-edit re-derive (optimistic: the 0 ms local apply; round-trip: awaitAppliedRefresh),
    // and the seam's comp time is stable under the ripple (everything left of the cut keeps
    // its comp time) — never pre-edit numbers.
    exec("aud.arm",{c0:t,c1:t,source:"splice"});
    ensureVisible(t);
    draw(); drawSrc(); }
  // ── Optimistic-write driver (Chunk 2, B1-B5), shared by every optimistic op ──────────
  // Permanent lightweight confirm log (B3): one line per optimistic confirm — a live proof of
  // client/server engine parity on the real docs. "match" is the expected case; "mismatch" is the
  // tripwire firing (that op drops to round-trip for the session). window.__optimisticStats is a
  // session tally the console / a test can read to assert zero mismatches across a run.
  const __optimisticStats: Record<string, number> = {applied:0,match:0,mismatch:0,stale:0,dropped:0};
  // Why this write is taking the slow path — logged at EVERY silent drop to round-trip.
  // On a big doc that's the whole difference between a 0 ms apply and a ~1s wait, so the
  // reason must be one console line away, never a guess (2026-07-18: a session round-
  // tripped every edit for hours and the stats showed only zeros).
  function logSkip(op: string, extra?: string){
    const why=SY.frozen?"write-frozen":(optimisticSkipReason(op)||extra||"?");
    __optimisticStats.skipped=(__optimisticStats.skipped||0)+1;
    console.log("[optimistic] "+op+" round-trip: "+why); }
  function logConfirm(op: string, verdict: string, seq: number | null){ __optimisticStats[verdict]=(__optimisticStats[verdict]||0)+1;
    console.log("[optimistic] "+op+" "+verdict+(seq!=null?" @seq"+seq:"")); }
  // Apply one op locally via the SAME builder the server runs (buildEdits), render at 0 ms, POST
  // {baseSeq}, confirm the server's post-apply hash. Only reached when the caller has already
  // checked canApplyOptimistically(opType) && !SY.frozen. opType keys sync.optimistic + the
  // peak-invalidation decision; editRecord is logged on divergence; okMsg is the success status.
  function optimisticEdit<O extends WriteName>(opType: O, buildEdits: EditBuilder, editRecord: unknown, params: WriteBody<O>, okMsg: string, tell: Outcome = {}){
    let edited: ResolvedProject, id: number;
    try{ ({edited,id}=applyLocalEdit(opType,buildEdits,editRecord)); }
    catch(err){ // the client builder rejected it — fall back to the round-trip (the server may differ)
      __optimisticStats.fallback=(__optimisticStats.fallback||0)+1;
      console.log("[optimistic] "+opType+" builder-fallback: "+((err as Error)?.message||String(err)));
      tellRoundTrip(opType,params,okMsg,tell); return; }
    __optimisticStats.applied++;
    // `id` guards every deferred step below: each asks isPending(id) before acting
    const baseSeq=store.state.sync.pending!.baseSeq;
    // 0 ms render from the locally-applied doc. Peak tiles are KEPT here (SY.pendingPeakInvalidate
    // stays false): comp-level ops (trim/cut/delete-range) never touch source audio; track-level
    // ops (redact/restore/silence-range) refresh the waveform on the confirm, once the server has
    // applied — invalidating now would only refetch the pre-apply peaks (A5/R5).
    void loadSegs(true);
    if(tell.after) setTimeout(function(){ tell.after!(null); },0);   // once that re-derive has run
    // Watchdog: a hung write POST (half-dead connection — fetch neither resolves nor rejects)
    // used to leave sync.pending set FOREVER: the FIFO stayed occupied (every later op silently
    // round-tripped) and the applied-poke swallow ate refreshes. Bound it: after 12s with no
    // confirm, drop the op, revert, resync. A late confirm reads as "stale" and is ignored.
    const watchdog=setTimeout(function(){
      if(!isPending(id)) return;
      logConfirm(opType,"dropped",null);
      rollbackPending(); tell.failed?.(); void loadSegs(true);
      editMsg("no confirmation from the server in 12s — reverted; re-check and retry",true);
      SY.pendingPeakInvalidate=true; void autoRefresh(); },12000);
    finalizePendingHash(edited,id)
      .then(function(posting){
        // A head-moved SSE during the finalize await can drop this pending op via
        // dropOptimismAndResync (sync.pending cleared/replaced; finalizePendingHash then reports false). Firing the POST now would 409 on
        // the stale baseSeq and trigger a redundant second resync — skip it if we're no longer
        // the current pending op (B4/B5).
        if(!posting) return;
        return postEdit(WRITES[opType].path as (typeof WRITES)[O]["path"],{baseSeq:baseSeq,...params})
          .then(function(res){ clearTimeout(watchdog);
            if(!isPending(id)) return; // watchdog already reverted — server truth refetched
            onOptimisticConfirm(opType,res,okMsg); }); })
      .catch(function(err){ clearTimeout(watchdog);
        if(!isPending(id)) return;
        tell.failed?.(); onOptimisticDropped(opType,err); }); }
  // Write-POST confirm (B3): match -> zero-repaint confirm (a track-level op refreshes its
  // waveform now the server has applied); mismatch -> the permanent tripwire (banner, refetch
  // server truth, drop this op to round-trip for the session); stale -> already dropped by a
  // 409/head-moved, ignore.
  function onOptimisticConfirm(opType: string, res: EditConfirmed, okMsg: string){
    const v=confirmPending(res); logConfirm(opType,v,res.seq);
    if(v==="match"){ editMsg(okMsg+pvRecheckHint(opType)); setEditDepths(res);
      // track-level edit changed the sequence audio: pull the true post-edit waveform now (the
      // fold + source lanes both draw from sequence-clock peaks). Comp-level ops keep their tiles.
      if(opInvalidatesPeaks(opType)){ peaksInvalidate(peakLevelFor(opType)); draw(); drawSrc(); }
      // the served audio window predates the edit — same staleness rule as autoRefresh, which
      // this zero-repaint path deliberately skips (census F4: old client staled audio on EVERY edit)
      if(PB.playing||PB.srcPlaying) SY.audioStale=true; else dropAudioWindows();
      return; }
    if(v==="mismatch"){
      tripwireBanner(opType);
      editMsg(okMsg+" — client render diverged, refreshed from server",false);
      setEditDepths(res);
      SY.pendingPeakInvalidate=opInvalidatesPeaks(opType); void autoRefresh(); }
  }
  // A dropped optimistic write (B4/B5): 409 (the head moved under us — CAS lost) routes through
  // the merge-freeze resync; 422 (apply-diverged) / network error just reverts + refetches. No
  // retry, no rebase (replaying onto a foreign head is the merge-desync class).
  function onOptimisticDropped(opType: string, err: unknown){
    __optimisticStats.dropped++;
    const status=err instanceof ApiError?err.status:undefined;
    if(status===409){
      void dropOptimismAndResync("the project moved on the server — your last edit lost the race. "
        +"Refreshed to the latest; re-check before editing, and run track-sync lint if speakers drifted.");
      return; }
    // 422 = the server-side apply threw while the client's local apply succeeded — a genuine
    // engine divergence (fst-serve did:false). Same shape as a hash mismatch (confirmPending): drop
    // this op type to round-trip for the session and raise the blue tripwire; without it a
    // systematic divergence of this shape would churn (rollback+refetch) forever instead of
    // falling back. Rollback + refetch still run below.
    if(status===422){
      store.update("sync",function(s){ s.optimistic[opType]=false; });
      tripwireBanner(opType); }
    rollbackPending();
    void loadSegs(true); // immediate visual rollback; autoRefresh then overwrites with server truth
    editMsg("edit didn’t apply ("+errText(err)+") — reverted",true);
    SY.pendingPeakInvalidate=opInvalidatesPeaks(opType); void autoRefresh(); }
  // Drop all pending optimism + resync to server truth (B5), shared by head-moved (external/tab)
  // and a 409 (our POST lost the compare-and-set). Both mean the head moved under us, so we never
  // rebase: freeze writes (before any further click), roll the doc plane back to the last confirmed
  // base, refetch /doc + relint, raise the merge alarm. Writes un-freeze at the clean resync point
  // (autoRefresh settled on the server's current {seq,hash}).
  function dropOptimismAndResync(msg: string){
    const dropped=rollbackPending();               // null if nothing was pending
    SY.mergeFrozen=true; applyFreeze();               // visible freeze BEFORE any click (B5.1)
    void loadSegs(true);                                // immediate visual rollback to the confirmed base
    renderWarnings([{message: msg + (dropped ? " Your last unconfirmed edit was dropped — re-check and re-apply." : "")}]);
    SY.pendingPeakInvalidate=true;
    return autoRefresh().then(function(){ SY.mergeFrozen=false; applyFreeze(); }); }
  // ↩ unresolve (edit-history slice 3): server-computed compensating edit for one
  // action-log entry. Round-trip only (the guard+builder consult the server's live head;
  // no client-side twin to run optimistically). The revert is an ordinary forward edit —
  // relint re-opens the finding, and ⌘Z undoes the revert itself.
  function doRevert(a: RevertArg){ if(!a||!a.id){ editMsg("no revert handle on this row",true); return; }
    editMsg("reverting "+(a.op||"edit")+"…");
    roundTrip("revert",{id:a.id},"reverted — the finding re-opens (⌘Z undoes the revert)").catch(writeFailed("revert")); }
  function doRemovePool(pool: string, n: number, conf?: string | null){ editMsg("removing "+n+" fillers…");
    roundTrip("remove-pool",conf?{comp:V.comp,pool:pool,conf:conf}:{comp:V.comp,pool:pool}).catch(writeFailed("remove-pool")); }
  // persist / retract a dismissal for this finding (rule + speaker + source span). The row
  // stays in LINT with its ignored flag flipped — it moves between the live chips and the
  // "ignored" chip rather than vanishing, so it can always be un-ignored in the UI.
  function doIgnore(i: FindingRowLike, on: boolean){ const body=ignoreBody(i,PANEL); if("refused" in body){ editMsg(body.why,true); return; }
    postJSON(on?"/ignore":"/unignore",body)
      .then(function(){ i.ignored=on; PR.ignored+=on?1:-1;
        editMsg(on?"ignored — under the “ignored” chip":"unignored — back in the list"); buildChips(); renderProbs(); })
      .catch(function(err){ editMsg("ignore failed: "+err.message,true); }); }
  // ── ⌘Z audition symmetry (docs/audition-design.md producer 3) ─────────────────────
  // After an undo/redo's refresh lands, re-arm the audition range around the region that
  // CHANGED — the restored material on undo, the re-removed splice on redo — so
  // reject-and-reconsider is as fluid as accept-and-continue. The span computation (the
  // before/after interval diff — kept comp intervals + refClips lane spans, mapped through
  // the shared splice rule) lives PURE in client/aud-rearm.ts (unit-tested there); this
  // wrapper only actuates: arm, keep in view, repaint.
  function rearmChanged(before: SegLike[], beforeClips: Record<string,[number,number][][]>){
    const span=rearmSpan(V.segs,V.refClips,before,beforeClips);
    if(!span) return;   // nothing mappable changed in this comp — keep whatever range is armed
    const [c0,c1]=span;
    exec("aud.arm",{c0:c0,c1:c1,source:"zundo"});
    ensureVisible(Math.max(0,Math.min(V.total,(c0+c1)/2)));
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
    if(dir==="undo"?!SY.editAvail.undo:!SY.editAvail.redo) return;
    editMsg(dir==="undo"?"undoing…":"redoing…");
    // pre-undo layout + lane spans for the ⌘Z re-arm diff (loadSegs replaces both wholesale,
    // so holding the references keeps the pre-undo values)
    const before=V.segs.slice(), beforeClips=V.refClips;
    PR.pendingCleared.clear(); PR.recheck=true;
    const okMsg=dir==="undo"?"undone":"redone";
    const plan=dir==="undo"?SY.undoPlan:SY.redoPlan;
    const fresh=!!plan&&SY.planSeq===store.state.doc.seq;
    if(!SY.frozen && fresh && canApplyOptimistically(dir)){
      optimisticEdit(dir,function(){ return plan; },{op:dir},{},okMsg,{after:function(){ rearmChanged(before,beforeClips); }});
      return; }
    logSkip(dir,plan?(SY.planSeq===store.state.doc.seq?undefined:"plan is for an older head"):"no plan advertised (refused, too big, or older server)");
    postJSON(WRITES[dir].path,{}).then(function(d){ setEditDepths(d);
        if(!("queued" in d)){ editMsg("nothing to "+dir,false); return; }
        // awaitAppliedRefresh's promise settles only after the refresh chain (incl. any
        // coalesced trailing rerun) — so the diff below reads post-refresh truth.
        return awaitAppliedRefresh(dir).then(function(r){ if(!r.refused) editMsg(okMsg); rearmChanged(before,beforeClips); }); })
      .catch(writeFailed(dir)); }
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
      // toSrcTime,orig} (TrimArg); the direction and the words come from trimCommand.
      { id:"edit.trim", run(arg){ run(trimCommand(arg,V.comp)); } },
      // edit.row — a Problems row's action, already planned (widgets/problems.ts act).
      { id:"edit.row", run(arg){ run(arg.cmd,arg.failed); } },
      // edit.redactTrack carries the optional coord ("sequence" for the source-panel cut-line drag —
      // s0/s1 are sequence/x-axis time; omitted = source time, as the cut-sound mute row passes). The
      { id:"edit.redactTrack", run(arg){ redactTrack(arg.speaker,arg.s0,arg.s1,arg.okMsg,arg.coord,arg.ref); } },
      // edit.restoreTrack — the inverse: the source-lane edge-drag INTO a removed band brings audio back.
      { id:"edit.restoreTrack", run(arg){ restoreTrack(arg.speaker,arg.s0,arg.s1,arg.okMsg,arg.ref); } },
      // Batch remove. Ids only — one History row, one undo. It used to be excluded from the
      // optimistic path on the reasoning that "a many-clip transform belongs to the
      // authoritative apply"; the eligibility harness (test/fst-optimistic-cases.ts) puts
      // that to the test instead of taking it on faith, and remove-taus passes: the share
      // path is byte-identical to the clone path and two independent applies agree on the
      // document hash. Comp-level, so the peak tiles survive (opInvalidatesPeaks).
      { id:"edit.removeSliverAll", run(arg){
          const ids=arg.tauIds; if(!ids||!ids.length) return;
          editMsg("removing "+ids.length+" clips…");
          const okMsg="removed "+ids.length+" clips — one undo restores them";
          commitEdit({op:"remove-taus",comp:V.comp,tauIds:ids},{tauIds:ids},okMsg); } },   // the POST is stamped with the working comp
      // Resolve slivers: the server plans and applies every open sliver in the comp (absorb /
      // delete stub / dismiss silence) as ONE commit. Round-trip only — the plan reads the
      // labeling, which lives server-side.
      { id:"edit.resolveSlivers", run(){
          editMsg("resolving slivers…");
          roundTrip("resolve-slivers",{},function(did){ const v=did?.slivers;   // the POST is stamped with the working comp
            return v?("slivers: "+v.absorbed+" absorbed · "+v.deleted+" deleted · "+v.kept+" kept"+(v.listen?" · "+v.listen+" left to listen":"")+" — one undo"):"slivers resolved"; })
            .catch(writeFailed("resolve-slivers")); } },
      // Trim silences — the batch of every un-dismissed tau-silence row in the comp, one commit.
      { id:"edit.trimSilence", run(){
          editMsg("trimming silences…");
          roundTrip("trim-silence",{},function(did){ const v=did?.silence;
            return v?("silences: "+v.applied+" cut · "+v.saved.toFixed(1)+"s removed — one undo"):"silences trimmed"; })
            .catch(writeFailed("trim-silence")); } },
      { id:"edit.ignore", run(arg){ doIgnore(arg.i,arg.on); } },
      { id:"edit.undo", run(){ doUndo(); } },
      // edit.redo/edit.deleteSel/edit.silenceSel — no surface exec's them today (redo rides #redoBtn, delete/silence ride sel.deleteOrSilence), but
      // registering them makes every edit reachable by id from the widget-neutral table.
      { id:"edit.redo", run(){ doRedo(); } },
      { id:"edit.deleteSel", run(){ doDeleteSel(); } },
      { id:"edit.silenceSel", run(){ doSilenceSel(); } },
      { id:"edit.removePool", run(arg){ doRemovePool(arg.pool,arg.n,arg.conf); } },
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
          const g=arg?.tauId?V.segs.find(s=>s.tauId===arg.tauId&&s.type==="kept"):V.segs[V.sel];
          if(!g||g.outStart==null||g.outEnd==null||!(g.outEnd>g.outStart)){
            editMsg("that clip is no longer in the timeline",true); V.sel=-1; return; }
          V.sel=-1; V.pick=null;
          deleteRange(g.outStart,g.outEnd); } },
    ],
  };
  return { widget, editMsg, setEditDepths, setHealth, autoRefresh, dropOptimismAndResync, queueRow, optimisticStats: __optimisticStats };
}
