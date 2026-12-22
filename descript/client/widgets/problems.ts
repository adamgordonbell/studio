// client/widgets/problems.ts — the Problems panel widget.
//
// Owns the PR store slice (the lint rows + filter/sort/cursor state) plus the two DOM render
// artifacts that stay OUT of the store as module state: PROBNAV (the visible-row -> <tr> map
// F8 walks) and the tombstone <tr>. The last module `let` in main.ts (tombstoneTr) disappears
// here — it lives in this widget's factory closure.
//
// Inbound (main.ts -> widget): plain imports. main.ts calls the returned loadLint/renderProbs/
// buildChips methods directly (the relint-completion + loadSegs seams), and imports the two pure
// classifiers (isRedact/probKey) the preview family still needs.
//
// Outbound (widget -> the rest of the client): every edit/preview/fold action goes through a
// command id via exec() from ../registry.js — this widget owns no edit and no canvas:
//   edit.redactTrack / edit.spread / edit.spreadOut / edit.fillerCut / edit.ignore / edit.undo /
//   edit.removePool  (registered in edits-controller.ts), preview.addABButton (widgets/preview-ab.ts),
//   fold.showRange   (widgets/fold.ts — the geometry+draw half of the old jumpToProblem, which
//                     reads compToX/relayout/segAtBiasAfter/draw/drawSrc, all fold-owned).
//
// Non-command, non-slice needs arrive via the typed `deps` object at creation: queueRow, EDIT,
// projectId, hesitations (the pure fmt formatter is imported straight from the leaf ../util.js).
// This widget carries no draw handles of its own — the only draw path it drove
// (jumpToProblem) is delegated to fold.showRange.
//
// This module joins the STRICT tsconfig program (client/tsconfig.check.json). The bodies below
// are the verbatim main.ts functions; only minimal honest annotations were added to satisfy
// strict (LintRowLike-typed params, Record<> for the string-keyed count/pool maps, explicit
// `any` for the dynamic getElementById-style lookups + the polymorphic sort keys, and non-null
// narrowings the sole callers already guarantee). No logic was restructured.

import { store } from "../store.js";
import { rowClipSpan, rowTrackSpan, type LintRowLike, type FindingRowLike } from "../store.js";
import { exec, type Widget, type Ctx } from "../registry.js";
import { fmt, fmtWhen, bootMark } from "../util.js";
import { A } from "../dom.js";
import { u } from "../mount.js";
import type { CompT } from "../time.js";
import { rowKey } from "../../lib/lint/finding-time.js";
import type { RuleName } from "../../lib/lint/rule-names.js";
import type { RowQuestion } from "../../lib/fst/marks.js";
import { spedClipOf, SPED_WHY } from "../../lib/fst/sped-clips.js";

/** one GET /history row (fst-serve's HRow) */
interface HistoryRow {
  at: string;
  op: string;
  kind: "resolve" | "manual" | "ignore";
  message: string;
  rule?: RuleName;
  speaker?: string;
  compTime: CompT | null;
  entryId?: string;
  revert?: { ok: boolean; reason?: string };
  /** the finding's span; its clock follows the rule (track or sequence) */
  s0?: number;
  s1?: number;
  run?: [number, number];
  seconds?: number;
}

// ── Pure classifiers exported for main.ts's preview family (pvIsRedactFamily/pvVariants/pvPlay
// still call these). They close over nothing, so they live at module scope, not in the factory.
// A cut through the other speaker's sound with a mute on offer (a "bleed") is its own
// filter/label/colour, split out of the cut-sound rule so the mute candidates can be isolated.
export function isRedact(i: LintRowLike){ return i.rule==="tau-cut-sound" && !!i.redact && Array.isArray(i.mutes) && i.mutes.length>0; }
/**
 * Where a finding is on the timeline RIGHT NOW, resolved from its source anchor.
 *
 * A row's `compTime` is lint-time geometry: measured when the lint ran, and stale the moment
 * anything shortens the composition ahead of it. Working down a list of removals invalidates
 * every row below the one you just acted on, so the next jump lands late and the error
 * compounds. The authoritative relint fixes it, but it is a full pass behind an SSE poke —
 * far slower than you click.
 *
 * The anchor is `tauId` — the finding's own CLIP. Clip identity survives everything that
 * moves a comp time, so asking the live segment list where that clip is now gives the true
 * position. Within the clip, the finding's source offset locates the point:
 *
 *     compTime = seg.outStart + (src - seg.sourceStart) / speed
 *
 * DELIBERATELY tauId AND NOT the source span alone. Source time looks like a universal
 * anchor and isn't: its clock varies per rule. tau-filler files `srcStart` in the RAW label
 * clock (its stable veto identity) and puts the sequence span in seqStart/seqEnd, and it is
 * not the only one. Resolving every row by source time was measured against a real episode and sent
 * 109 of 452 findings to the wrong place — off by 7 to 14 seconds, silently, because a raw
 * time compared against a sequence-clock segment still finds *a* match. Staleness you can
 * see beats a confident jump to the wrong second. So: only rows carrying a clip id resolve,
 * and the source offset is used only after that id has fixed which clip we are inside.
 *
 * Today that is tau-suspect-sliver. Any rule that wants live positioning need only emit
 * `tauId` in its Issue.data — nothing else about it has to change.
 *
 * Returns null when there is no id, or the clip is no longer in the timeline (removed,
 * merged away). Every caller then falls back to the stored compTime.
 */
function liveCompTime(i: LintRowLike, end = false): number | null {
  if(!i.tauId) return null;
  const s=store.state.view.segs.find(g=>g.tauId===i.tauId&&g.type==="kept");
  if(!s||s.outStart==null||s.outEnd==null) return null;
  // The span on the CLIP clock only (rowClipSpan) — a track-time span is a different axis
  // from the clip's sourceStart and gets the clip-edge fallback below, by declared clock
  // rather than by happening to fall outside the clip.
  const cs = rowClipSpan(i);
  const src = cs ? (end ? cs.s1 : cs.s0) : null;
  // No usable offset, or one outside this clip's own source span (a stale or
  // different-clock value): fall back to the clip's edges, which are still correct.
  // A row about one EDGE of the clip (tau-cut-sound's cutEdge) is at that edge: a cut at the
  // clip's end is not at its start.
  if(src==null||s.sourceStart==null||s.sourceEnd==null||src<s.sourceStart||src>s.sourceEnd)
    return (i.cutEdge ? i.cutEdge==="end" : end) ? s.outEnd : s.outStart;
  return s.outStart+(src-s.sourceStart)/(s.speed??1);
}

export function probKey(i: LintRowLike){ return i.srcStart!=null&&i.srcEnd!=null
  ? i.rule+"|"+(i.speaker||"")+"|"+(+i.srcStart).toFixed(3)+"|"+(+i.srcEnd).toFixed(3)
  : rowKey(i); }

export interface ProblemsDeps {
  /** mark a row queued + disable its buttons while an edit is in flight (main.ts queueRow) */
  queueRow: (tr: HTMLElement) => void;
  /** --allow-write is on (main.ts EDIT = ALLOWWRITE); fixed at boot */
  EDIT: boolean;
  /** CURRENT project id, for the fixture-locator copy — a getter (not a frozen string):
   *  the project picker swaps projects live via POST /load without a reload, so a boot-time
   *  const would stamp the OLD id after a switch (main.ts curProjectId). */
  projectId: () => string;
  /** the build-time hesitation lexicon (BOOT.hesitations) */
  hesitations: string[];
}

export interface ProblemsWidget {
  widget: Widget;
  loadLint: () => void;
  renderProbs: () => void;
  buildChips: () => void;
  /** The armed finding's primary action, named — null when it has none. The keys panel
   *  reads this so the `x` row says what x will actually do right now. */
  armedActionLabel: () => string | null;
  /** the current row carries a question — the digit keys answer it */
  hasQuestion: () => boolean;
}

export function createProblems(deps: ProblemsDeps): ProblemsWidget {
  const { queueRow, EDIT } = deps;
  const projectId = deps.projectId;   // live getter — read at copy time, not frozen at boot
  const PR = store.state.problems;
  const V = store.state.view;
  const SY = store.state.sync;
  const PB = store.state.playback; // the armed band's own finding (audFinding) gates the x/m triage commands

  // F8-style problem walking (VS Code's next/prev problem): PROBNAV is the visible
  // (filtered+sorted) jumpable rows, probIdx the cursor. Click a row or press
  // F8 / Shift+F8 (aliases n / p) — the timeline jumps and the row highlights.
  // probIdx (the cursor) retired into PR.probIdx (store.state.problems; initialState seeds -1). PROBNAV (row->tr render map) stays a module let — DOM artifact, out of the store.
  const PROBNAV: { i: LintRowLike; tr: HTMLTableRowElement }[] = [];
  // Identity-anchored selection: the cursor is a FINDING (curSel, keyed by the same
  // rule+speaker+source-span identity the ignore store uses), not a row index. Lists
  // rebuild under the cursor constantly (relint after every edit, chip toggles) — a
  // positional cursor silently becomes a different finding when rows above it clear.
  // When the selected finding disappears (resolved by an edit, or ignored), the row
  // stays put as a greyed TOMBSTONE until the user moves; next/prev from a tombstone
  // resolve by episode time, never by the dead index.
  // curSel (the identity-anchored finding cursor) retired into PR.curSel (store.state.problems; initialState seeds null). tombstoneTr (the greyed dead-finding row) stays a module let — DOM artifact, out of the store.
  let tombstoneTr: HTMLTableRowElement | null = null;

  // Ignored and resolved rows arrive flagged and live in the Done view. Word-label confidence
  // (i.conf; absent = high) is no longer a filter: low moved the row down a tier server-side
  // (lib/fst/tier.ts) and shows as a ⚠ badge; rescued (imprint-vouched) shows ↺. Batch ops
  // cut high + rescued; low only batches when the visible rows are all low.
  function rowConf(i: LintRowLike){ return i.conf==="low"?"low":i.conf==="rescued"?"rescued":"high"; }

  const esc=(t: string)=>t.replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"} as Record<string,string>)[c]);
  function clearTombstone(){ if(tombstoneTr){ tombstoneTr.remove(); tombstoneTr=null; } }
  function setCurProb(k: number){
    if(!PROBNAV.length)return;
    k=((k%PROBNAV.length)+PROBNAV.length)%PROBNAV.length;
    clearTombstone();
    if(PR.probIdx>=0&&PROBNAV[PR.probIdx])PROBNAV[PR.probIdx].tr.classList.remove("current");
    PR.probIdx=k; const e=PROBNAV[k]; PR.curSel=e.i;
    e.tr.classList.add("current");
    if(e.tr.scrollIntoView)e.tr.scrollIntoView({block:"nearest"});
    jumpToProblem(e.i.compTime,e.i.compTimeEnd,e.i);
  }
  function stepProblem(dir: number){ if(!PROBNAV.length)return;
    // Cursor lost its index (tombstone, or a re-render where identity re-anchor missed)
    // but we still know WHERE the user was: recover nearest OPEN finding by episode
    // time. Never restart the walk at the top of the list mid-triage.
    if((tombstoneTr||PR.probIdx<0)&&PR.curSel){
      const t=PR.curSel.compTime!=null?PR.curSel.compTime:(dir>0?-Infinity:Infinity);
      let k=-1;
      if(dir>0){ for(let j=0;j<PROBNAV.length;j++){ const c=PROBNAV[j].i.compTime; if(c!=null&&c>=t){ k=j; break; } } if(k<0)k=0; }
      else { for(let j=PROBNAV.length-1;j>=0;j--){ const c=PROBNAV[j].i.compTime; if(c!=null&&c<=t){ k=j; break; } } if(k<0)k=PROBNAV.length-1; }
      setCurProb(k); return; }
    setCurProb(PR.probIdx<0?(dir>0?0:PROBNAV.length-1):PR.probIdx+dir); }
  // Auto-filler: the exact subset the "edit remove-fillers" batch op would take —
  // free-tier AND every word a pure hesitation. Its own chip so the batch can be
  // reviewed (and rows ignored) before running it.
  const HES=new Set(deps.hesitations);
  function allHes(i: LintRowLike){ if(!i.text)return false;
    const ws=String(i.text).toLowerCase().split(/\s+/).map(function(w){return w.replace(/[^a-z']/g,"");}).filter(Boolean);
    return ws.length>0&&ws.every(function(w){return HES.has(w);}); }
  // ── questions (lib/fst/marks.ts, docs/questions.md) ───────────────────────────
  // A question rides on a row (`questions`): on the lint finding it is about, or on a row of
  // its own at a track point. Its answer buttons sit with the row's action buttons but only
  // RECORD (dashed outline; nothing is edited) — saved at once to <set>.feedback.json.
  /** the row's questions, narrowed to the set the question view is showing */
  function rowQs(i: LintRowLike | null | undefined): RowQuestion[] { return (i?.questions??[]).filter(q=>!PR.qSet||q.set===PR.qSet); }
  function qAnswered(q: RowQuestion){ return q.answer.length>0||!!q.answerNote; }
  /** Save one question's whole answer. Updates the question in place so a re-render keeps it
   *  without waiting for the next /lint, and the set's tally with it. */
  function saveAnswer(q: RowQuestion, choices: string[], note: string): Promise<void>{
    const was=qAnswered(q);
    return fetch(u("/marks/feedback"),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({set:q.set,id:q.id,choices,note})})
      .then(r=>r.json()).then(j=>{ if(!j.ok) throw new Error(j.error||"not saved");
        q.answer=choices.slice(); q.answerNote=note||undefined;
        const sum=PR.questionSets.find(x=>x.set===q.set); if(sum) sum.answered+=(qAnswered(q)?1:0)-(was?1:0); }); }
  /** the answer after pressing choice `c`: a checkbox toggles, a radio picks (or clears) */
  function pressed(q: RowQuestion, c: string): string[] {
    if(!q.multi) return q.answer.includes(c)?[]:[c];
    const on=q.answer.includes(c);
    return q.choices.filter(x=>x===c?!on:q.answer.includes(x));
  }
  // An answer that never reached the server: say so on the status line, in the edit-failure red.
  function markFailed(err: unknown){ const h=A("#hint"); if(!h) return; h.style.color="#ff6b6b"; h.textContent="answer not saved: "+(err instanceof Error?err.message:String(err)); }
  const qGlyph=(q: RowQuestion, on: boolean)=>q.multi?(on?"☑":"☐"):(on?"◉":"○");
  /** Paint a question's chips + the row's badge from the question's current answer. */
  function paintQ(tr: HTMLElement, q: RowQuestion, root: HTMLElement = tr){
    for(const b of Array.from(root.querySelectorAll<HTMLButtonElement>('button.qact[data-qset="'+CSS.escape(q.set)+'"][data-qid="'+CSS.escape(q.id)+'"]'))){
      const c=b.dataset.v as string, k=q.choices.indexOf(c), on=q.answer.includes(c);
      b.classList.toggle("on",on); b.setAttribute("aria-pressed",String(on)); b.textContent=qGlyph(q,on)+" "+(k+1)+" "+c; }
    const bg=tr.querySelector<HTMLElement>(".qbadge"); if(bg){ const qs=rowQs(PR.rows.find(r=>r.questions?.includes(q))??null);
      const all=qs.length>0&&qs.every(qAnswered); bg.textContent=all?"?✓":"?"; bg.classList.toggle("done",all); tr.dataset.answered=all?"1":"0"; }
  }
  /** One question's controls on its row: a chip per choice (record-only), and a note. */
  function renderQ(td: HTMLElement, tr: HTMLElement, q: RowQuestion){
    const w=document.createElement("div"); w.className="qline";
    q.choices.forEach((c,k)=>{ const b=document.createElement("button"); b.className="qact"; b.dataset.qset=q.set; b.dataset.qid=q.id; b.dataset.v=c;
      b.title=(q.multi?"tick any that apply":"pick one")+" (key "+(k+1)+" on the current row) — records your answer only, nothing is edited; saved to "+q.set+".feedback.json";
      b.onclick=ev=>{ ev.stopPropagation(); saveAnswer(q,pressed(q,c),q.answerNote||"").then(()=>{ paintQ(tr,q); buildChips(); }).catch(markFailed); };
      w.appendChild(b); });
    const nt=document.createElement("input"); nt.className="qnote"; nt.placeholder="note"; nt.value=q.answerNote||""; nt.dataset.qset=q.set; nt.dataset.qid=q.id;
    nt.title="a note with your answer (saved when you leave the field)";
    nt.onclick=ev=>ev.stopPropagation(); nt.onkeydown=ev=>{ ev.stopPropagation(); if(ev.key==="Enter"||ev.key==="Escape") nt.blur(); };
    nt.onchange=()=>{ saveAnswer(q,q.answer,nt.value).then(()=>{ paintQ(tr,q); buildChips(); }).catch(markFailed); };
    w.appendChild(nt); td.appendChild(w); paintQ(tr,q,w);
  }
  /** Clear (archive) a whole question set — two clicks, like Remove all. */
  let qClearArm: { set: string; timer: ReturnType<typeof setTimeout> } | null = null;
  function clearSet(set: string){
    if(qClearArm&&qClearArm.set===set){ clearTimeout(qClearArm.timer); qClearArm=null;
      fetch(u("/marks/clear"),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({set})}).then(r=>r.json()).then(j=>{
        if(!j.ok) throw new Error(j.error||"not cleared");
        PR.qOnly=false; PR.qSet=""; PR.qOpen=false; loadLint(); }).catch(markFailed);
      return; }
    if(qClearArm) clearTimeout(qClearArm.timer);
    qClearArm={set,timer:setTimeout(()=>{ qClearArm=null; buildChips(); },4000)};
    buildChips();
  }
  // A filler someone is talking over is in NO cut pool, whatever its own edges: a cut takes
  // that stretch from every speaker. It keeps its row (plain tau-filler chip) with Silence only.
  function isAutoFiller(i: LintRowLike){ return i.rule==="tau-filler"&&!i.otherTalking&&i.category==="free"&&allHes(i); }
  // The two "almost auto" axes, each one step from the batch predicate:
  //   seam-safe — free-tier like/right: the cut is clean by construction, the WORD is the question.
  //   word-safe — near-tier pure hesitations: the word is disposable, the SEAM is the question.
  // Reviewing these is how the auto set grows: removals here calibrate the lexicon / freeDb.
  function isSeamSafe(i: LintRowLike){ return i.rule==="tau-filler"&&!i.otherTalking&&i.category==="free"&&!allHes(i); }
  function isWordSafe(i: LintRowLike){ return i.rule==="tau-filler"&&!i.otherTalking&&i.category==="near"&&allHes(i); }
  // Cut-sound sub-kind: "closable" carries an ACTION (the seam is narrow enough to close),
  // so it gets its own chip stop; the rest file under the rule.
  function loudKind(i: LintRowLike){
    if(i.rule!=="tau-cut-sound") return null;
    return i.seamGap!=null ? "closable" : null;
  }
  // A sliver's verdict (server-side, lib/fst/sliver-plan.ts) is its TIER of tau-suspect-sliver,
  // not its own rule: same finding, four populations — absorb (length kept), delete (orphan
  // trim stub), keep (harmless silence), listen (needs an ear). Splitting here gives each a
  // chip stop, so the one population that needs you can be soloed.
  function sliverTier(i: LintRowLike){ return i.rule==="tau-suspect-sliver"&&i.sliverAction?"sliver-"+i.sliverAction:null; }
  // The type a row files under in the type chips. Slivers are ONE type: the verdict
  // (absorb/delete/keep vs listen) already decides the tier, and the row tag shows it.
  function typeKey(i: LintRowLike){ return isRedact(i)?"redact":isAutoFiller(i)?"auto-filler":isSeamSafe(i)?"seam-safe":isWordSafe(i)?"word-safe":i.rule==="tau-suspect-sliver"?"sliver":(loudKind(i)??i.rule); }
  function typeLabel(i: LintRowLike | string){ const rule=typeof i==="string"?i:(sliverTier(i)??i.rule); if(SLIVER_LABEL[rule]) return SLIVER_LABEL[rule]; if(typeof i!=="string"){ if(isRedact(i))return "redact"; if(isAutoFiller(i))return "auto-filler"; if(isSeamSafe(i))return "seam-safe"; if(isWordSafe(i))return "word-safe"; } if(rule==="closable") return "cut-sound";
    if(rule.startsWith("mark-")) return "question";
    return rule==="tau-energy-cut"?"loud-cut":rule.replace(/^tau-suspect-|^tau-|^alignment-|^anchor-/,""); }
  // glyph + word per verdict, so the tiers read apart without colour
  const SLIVER_LABEL: Record<string, string>={"sliver-absorb":"⊂ absorb","sliver-delete":"✕ stub","sliver-keep":"○ keep","sliver-listen":"♪ listen"};
  // Continuer chip carries a glyph (◗) so it reads distinctly without relying on
  // colour — the amber/blue palette is colorblind-safe but the shape is the tell.
  // Type-chip labels: family · sub-type, so the chips read as one list without groups.
  const CHIP_LABEL: Record<string, string>={
    "redact":"bleed", "tau-continuer":"◗ continuer", "tau-crosstalk":"⇄ crosstalk", "sliver":"sliver",
    "auto-filler":"filler·auto", "seam-safe":"filler·seam", "word-safe":"filler·word", "tau-filler":"filler·near",
    "closable":"cut-sound·⇥ closable",
  };
  function chipLabel(key: string){ return CHIP_LABEL[key]??typeLabel(key); }
  // ── triage model (docs/fst-triage-design.md): View · Tier · Type ──────────────
  // View = which list (to do / done / history). Tier = how urgent (server-stamped, low
  // confidence already folded in). Type = one type within the tier, or all of them.
  const TIERS: { id: "fix"|"check"|"info"|"all"; glyph: string; label: string; tip: string }[] = [
    { id:"fix",   glyph:"▲", label:"Fix",   tip:"you will hear it — overlapping voices, clipped or missing words, bleeds. Act on these." },
    { id:"check", glyph:"●", label:"Check", tip:"you might hear it — fillers, continuers, no-breath seams, slivers to listen to. Listen and decide. Low-confidence Fix rows land here too." },
    { id:"info",  glyph:"○", label:"Info",  tip:"probably fine, or not something you hear — sequence prep, planned slivers, long silences, and low-confidence Check rows." },
    { id:"all",   glyph:"",  label:"All",   tip:"every open finding in time order — one pass through the whole episode" },
  ];
  function rowTier(i: LintRowLike){ return i.tier??"check"; }
  function isDone(i: LintRowLike){ return !!(i.resolved||i.ignored); }
  /** In the current view (and, for To do, the current tier) — before the type chip. */
  function inView(i: LintRowLike){
    return PR.view==="done" ? isDone(i) : !isDone(i)&&(PR.tier==="all"||rowTier(i)===PR.tier);
  }
  function passesTypeFilter(i: LintRowLike){ return !PR.typeSel||typeKey(i)===PR.typeSel; }
  /** the composition PR.rows are about (a failed load keeps them only while it is still open) */
  let rowsOf="";
  function loadLint(){
    const want=projectId()+"|"+V.comp;
    fetch(u("/lint?marks=1&comp="+encodeURIComponent(V.comp))).then(async r=>{
      const d=await r.json().catch(()=>null);
      if(!r.ok||!Array.isArray(d?.issues)) throw new Error(d?.error||"HTTP "+r.status);
      return d;
    }).then(d=>{
      PR.rows=d.issues; PR.ignored=d.ignored||0; PR.questionSets=d.questions||[]; PR.lintError=null; rowsOf=want;
      if(PR.qSet&&!PR.questionSets.some(x=>x.set===PR.qSet)){ PR.qSet=""; PR.qOnly=false; }   // its set was cleared
      PR.pendingCleared.clear();   // fresh lint is authoritative — cleared rows come back resolved (or open, if the edit failed)
      PR.recheck=false;            // …and it is what an undo was waiting on: rows are truth again
      buildChips(); renderProbs();   // count shown in the panel title (#probtitle)
      bootMark("lint");
    }).catch(err=>{
      // No answer is not "no problems": the last rows stay, marked stale (paintLintError).
      PR.lintError=err instanceof Error?err.message:String(err);
      if(rowsOf!==want){ PR.rows=[]; PR.ignored=0; buildChips(); renderProbs(); }   // another composition's rows
      else paintLintError();
    });
  }
  /** The ⚠ badge beside the title and the dimmed table, while the last /lint load failed. */
  function paintLintError(){
    A("#linterr")?.remove();
    A("#problems")?.classList.toggle("stale",!!PR.lintError&&PR.view!=="history");   // history is its own fetch
    if(!PR.lintError) return;
    const b=document.createElement("span"); b.id="linterr"; b.className="tdtag lowconf"; b.textContent="⚠ lint failed";
    b.title="the findings could not be loaded: "+PR.lintError+"\n\n"+(PR.rows.length?"the rows shown are from the last load that worked":"this is not “no problems”")+" — tried again after the next edit or a page reload";
    A("#probtitle")?.after(b);
  }
  function seg(cls: string, items: { on: boolean; html: string; tip: string; id?: string; click: ()=>void }[]){
    const g=document.createElement("span"); g.className="segctl "+cls;
    for(const it of items){
      const b=document.createElement("span"); b.className="segbtn"+(it.on?" on":""); if(it.id) b.id=it.id;
      b.innerHTML=it.html; b.title=it.tip; b.onclick=()=>{ it.click(); buildChips(); renderProbs(); };
      g.appendChild(b);
    }
    return g;
  }
  function buildChips(){
    const wrap=A("#typefilter"); if(!wrap)return; wrap.innerHTML="";
    const open=PR.rows.filter(i=>!isDone(i));
    const nDone=PR.rows.length-open.length;
    const cct=(n: number)=>'<span class="cct">'+n+'</span>';
    // 1. View
    wrap.appendChild(seg("viewseg",[
      { on:PR.view==="todo", html:"To do"+cct(open.length), id:"todoView", tip:"findings still open", click:()=>{ PR.view="todo"; PR.typeSel=""; } },
      { on:PR.view==="done", html:"Done"+cct(nDone), id:"doneView", tip:"what you already handled — resolved by an edit (✓, with ↩ revert) or ignored (✗, with un-ignore)", click:()=>{ PR.view="done"; PR.typeSel=""; } },
      { on:PR.view==="history", html:"History", id:"historyChip", tip:"everything you did, in the order you did it — resolves, ignores, manual edits, reverts (newest first). "
          +"The durable record: it survives restarts and Descript-side edits, and each ↩ is recomputed against the live document.",
        click:()=>{ PR.view="history"; } },
    ]));
    if(PR.view==="history") return;
    // Questions: "? a/n" shows only rows with a question (any view, tier or type) — the chip
    // counts answered / asked; ○ narrows to unanswered; one chip per set when there are
    // several; ✕ clears (archives) the set shown, after a second click.
    const sets=PR.questionSets;
    if(sets.length){
      const shown=sets.filter(x=>!PR.qSet||x.set===PR.qSet);
      const nA=shown.reduce((a,x)=>a+x.answered,0), nI=shown.reduce((a,x)=>a+x.items,0);
      const qc=document.createElement("span"); qc.id="qChip"; qc.className="chip qchip"+(PR.qOnly?" onchip":"");
      qc.innerHTML="? "+(PR.qSet?esc(shown[0]?.title??PR.qSet):"questions")+'<span class="cct">'+nA+"/"+nI+"</span>";
      qc.title=(PR.qOnly?"showing only rows with a question — click to go back to the findings":"show only rows that carry a question")
        +" · "+nA+" of "+nI+" answered"+shown.map(x=>"\n"+x.title+(x.ask?" — "+x.ask:"")+(x.placed<x.items?" ("+(x.items-x.placed)+" not in this comp)":"")).join("");
      qc.onclick=()=>{ PR.qOnly=!PR.qOnly; if(!PR.qOnly) PR.qOpen=false; buildChips(); renderProbs(); };
      wrap.appendChild(qc);
      if(PR.qOnly){
        const oc=document.createElement("span"); oc.id="qOpenChip"; oc.className="chip"+(PR.qOpen?" onchip":"");
        oc.textContent=PR.qOpen?"○ unanswered only":"○ unanswered"; oc.title="show only questions you have not answered yet";
        oc.onclick=()=>{ PR.qOpen=!PR.qOpen; buildChips(); renderProbs(); }; wrap.appendChild(oc);
        if(sets.length>1) for(const x of sets){ const on=PR.qSet===x.set; const sc=document.createElement("span"); sc.className="chip"+(on?" onchip":"");
          sc.dataset.qset=x.set; sc.innerHTML=esc(x.title)+'<span class="cct">'+x.answered+"/"+x.items+"</span>"; sc.title=(x.ask||x.title)+(on?" — click for every set":" — only this set");
          sc.onclick=()=>{ PR.qSet=on?"":x.set; buildChips(); renderProbs(); }; wrap.appendChild(sc); }
        const target=PR.qSet||(sets.length===1?sets[0].set:"");
        if(target){ const armed=qClearArm?.set===target; const t=sets.find(x=>x.set===target)!;
          const cc=document.createElement("span"); cc.id="qClearChip"; cc.className="chip"+(armed?" onchip":"");
          cc.textContent=armed?"✕ really clear “"+t.title+"”?":"✕ clear set";
          cc.title="done with these questions: archive the set and its answers (archive/ beside it — nothing is lost, the agent can still read them) and show the rows as they were";
          cc.onclick=()=>clearSet(target); wrap.appendChild(cc); }
      }
    }
    if(PR.qOnly) return;   // the question view ignores tier and type — don't offer them
    // 2. Tier (To do only)
    if(PR.view==="todo"){
      const n=(t: string)=>t==="all"?open.length:open.filter(i=>rowTier(i)===t).length;
      wrap.appendChild(seg("tierseg",TIERS.map(t=>({ on:PR.tier===t.id, html:(t.glyph?t.glyph+" ":"")+t.label+(t.id==="all"?"":cct(n(t.id))), tip:t.tip,
        click:()=>{ PR.tier=t.id; PR.typeSel=""; } }))));
    }
    // 3. Types present in this view. Click = only this type; click again = all.
    const counts: Record<string, number>={};
    for(const i of PR.rows) if(inView(i)){ const k=typeKey(i); counts[k]=(counts[k]||0)+1; }
    if(PR.typeSel&&!counts[PR.typeSel]) PR.typeSel="";   // its last row went — back to all
    const keys=Object.keys(counts).sort((a,b)=>counts[b]-counts[a]||(a<b?-1:1));
    if(keys.length>1||PR.typeSel){
      for(const key of keys){
        const on=PR.typeSel===key;
        const ch=document.createElement("span");
        ch.className="chip"+(key==="redact"?" redactchip":key==="tau-continuer"||key==="tau-crosstalk"?" continuerchip":"")+(on?" onchip":"")+(PR.typeSel&&!on?" off":"");
        ch.innerHTML=chipLabel(key)+cct(counts[key]);
        ch.title=on?"showing only "+chipLabel(key)+" — click for all types":"show only "+chipLabel(key);
        ch.onclick=()=>{ PR.typeSel=on?"":key; buildChips(); renderProbs(); };
        wrap.appendChild(ch);
      }
    }
    // Done only: order by timeline position or by when you acted.
    if(PR.view==="done"&&nDone>0){
      const byTime=PR.sort.key==="when";
      const sc=document.createElement("span"); sc.className="chip"+(byTime?" onchip":"");
      sc.id="sortToggle";
      sc.textContent=byTime?"sort: edit time":"sort: position";
      sc.title="order by timeline position, or by when you acted (newest first)";
      sc.onclick=()=>{ if(PR.sort.key==="when"){ PR.sort.key="time"; PR.sort.dir=1; } else { PR.sort.key="when"; PR.sort.dir=-1; } buildChips(); renderProbs(); };
      wrap.appendChild(sc);
    }
  }
  function renderProbs(){
    paintLintError();
    if(PR.view==="history"){
      // the pool fire button belongs to the problems table — without this it lingers
      // from the last problems render, offering "Remove all" against the history feed
      const rm=A("#removeAllBtn"); if(rm) rm.style.display="none";
      disarmRemoveAll();
      // Same reasoning for the fold's marker lane: it mirrors the FINDINGS list, and there
      // isn't one while History shows. Leaving the marks up would strand them against a
      // list you can no longer click back to.
      PR.markers.length=0; exec("fold.repaint");
      renderHistory(); return;
    }
    const rows=PR.rows.filter(i=>(PR.qOnly?rowQs(i).length>0&&(!PR.qOpen||!rowQs(i).every(qAnswered)):inView(i)&&passesTypeFilter(i))&&!(PR.pendingCleared.has(probKey(i))&&!i.resolved));
    const k=PR.sort.key, dir=PR.sort.dir;
    // "when" = the moment the action was recorded (resolve/ignore stamps, ISO strings —
    // lexicographic order IS time order). Open rows have no stamp and sink to the end.
    const whenOf=(i: LintRowLike)=> i.resolvedAt||i.ignoredAt||"";
    rows.sort((a,b)=>{ let av: number | string,bv: number | string;
      if(k==="time"){ av=a.compTime==null?Infinity:a.compTime; bv=b.compTime==null?Infinity:b.compTime; }
      else if(k==="when"){ av=whenOf(a); bv=whenOf(b); if(!av&&bv)return 1; if(av&&!bv)return -1; }
      else if(k==="type"){ av=typeLabel(a); bv=typeLabel(b); }
      else if(k==="sev"){ av=a.severity==="error"?0:1; bv=b.severity==="error"?0:1; }
      else { av=(a.said??a.message??"").toLowerCase(); bv=(b.said??b.message??"").toLowerCase(); }
      return (av<bv?-1:av>bv?1:0)*dir; });
    const nRes=PR.rows.filter(i=>i.resolved).length;
    // PR.recheck: an undo/redo landed and these rows are still the PRE-undo lint, so the
    // "resolved" ones are precisely what may have just re-opened. Say that rather than
    // letting a stale ✓ read as fact for the ~1.4s the relint takes.
    const tt=A("#probtitle"); if(tt) tt.textContent=(PR.view==="done"?(nRes+" resolved · "+PR.ignored+" ignored · "):"")+(PR.recheck?"re-checking after undo…":"");
    updateRemoveAll(rows);
    const body=A("#probbody"); if(!body)return; body.innerHTML="";
    PR.markers.length=0;   // rebuilt below alongside PROBNAV — the fold lane draws this
    PROBNAV.length=0; PR.probIdx=-1; tombstoneTr=null;   // rebuilt below from the filtered+sorted jumpable rows (F8 walks this)
    for(const i of rows){
      const tr=document.createElement("tr");
      tr.className=(i.compTime!=null?"jump ":"")+(isRedact(i)?"redact":i.rule==="tau-continuer"?"continuer":i.rule==="tau-cut-sound"?"seam":"")+(i.ignored?" ignoredrow":"")+(i.resolved?" resolvedrow":"")+(i.resolved&&PR.recheck?" provisional":"");
      // severity as glyph + colour, never colour alone (red/amber is a colorblind trap):
      // ▲ error, ● warning, ✓ resolved — the shape carries the meaning by itself.
      // ▲ fix · ● check · ○ info (the tier), ✓ resolved, ✗ ignored. ▲ goes red on a hard error.
      const tierOf=rowTier(i);
      // Test handles (docs/fst-offline-plan.md step 4): find a row by what it IS, never by
      // its position — the e2e helper row(page,{rule,t}) reads these.
      tr.dataset.rule=i.rule; tr.dataset.key=probKey(i); tr.dataset.tier=tierOf;
      tr.dataset.state=i.resolved?"done":i.ignored?"ignored":"open";
      if(i.compTime!=null) tr.dataset.t=(+i.compTime).toFixed(2);
      if(i.category) tr.dataset.cat=String(i.category);
      if(i.srcStart!=null&&i.srcEnd!=null) tr.dataset.dur=(+i.srcEnd-+i.srcStart).toFixed(2);
      const sev=i.resolved?["✓","#8fc7ff","resolved"]:i.ignored?["✗","#9aa3b2","ignored"]
        :i.severity==="error"?["▲","#ff5252","error — a document defect"]
        :tierOf==="fix"?["▲","#d9a94e","fix — you will hear it"]:tierOf==="check"?["●","#8fc7ff","check — listen and decide"]:["○","#9aa3b2","info — probably fine"];
      const td0=document.createElement("td"); td0.className="c-sev";
      td0.innerHTML='<span class="sevg" style="color:'+sev[1]+'" title="'+sev[2]+'">'+sev[0]+'</span>'; tr.appendChild(td0);
      // live position, so the column agrees with where clicking the row actually goes
      const shown=liveCompTime(i)??i.compTime;
      const td1=document.createElement("td"); td1.className="c-time"; td1.textContent=shown!=null?fmt(shown).replace(/\.\d+$/,""):"–"; tr.appendChild(td1);
      const td2=document.createElement("td"); td2.className="c-type"; const tg=document.createElement("span"); tg.className="tdtag"; tg.textContent=typeLabel(i); if(i.sliverWhy) tg.title=i.sliverWhy; td2.appendChild(tg);
      if(rowConf(i)==="low"){ const lc=document.createElement("span"); lc.className="tdtag lowconf"; lc.textContent="⚠ low";
        lc.title=(i.confWhy||"word-label confidence low — tile anchors suspect")+" · moved down a tier for it"; td2.appendChild(lc); }
      else if(rowConf(i)==="rescued"){ const rc=document.createElement("span"); rc.className="tdtag rescconf"; rc.textContent="↺ resc";
        rc.title=i.confWhy||"imprint-vouched — alignment checks failed but the acoustic match passes; review first"; td2.appendChild(rc); }
      const qs=rowQs(i);
      if(qs.length){ const bg=document.createElement("span"); bg.className="tdtag qbadge";
        bg.title=qs.map(q=>q.title+(q.ask?" — "+q.ask:"")+"\n"+q.text+(q.note?"\n"+q.note:"")).join("\n\n")+"\n\n(record-only: answering edits nothing)";
        td2.appendChild(bg); tr.dataset.q=qs.map(q=>q.set+"/"+q.id).join(" "); }
      tr.appendChild(td2);
      const td3=document.createElement("td"); td3.className="c-msg";
      const msgspan=document.createElement("span"); msgspan.textContent=i.message as string; td3.appendChild(msgspan);
      // resolved rows are the read-only record of a past fix: what op cleared it, when —
      // click still jumps, so the fix can be re-listened to. No action buttons.
      if(i.resolved){ const rt=document.createElement("span"); rt.className="tdtag tsdone";
        rt.textContent="✓ "+(i.resolvedOp||"resolved")+(i.resolvedAt?" · "+i.resolvedAt.slice(0,10):"");
        rt.title="an edit resolved this finding — click the row to jump and listen to the result";
        td3.appendChild(rt);
        // ↩ unresolve (slice 3): compensating edit that re-opens exactly this finding,
        // out of order — #13–#40 stay put. Greyed with the guard's reason when it can't.
        if(EDIT&&i.entryId&&i.revert){
          const rb=document.createElement("button"); rb.className="ignoreact"; rb.textContent="↩ revert";
          if(i.revert.ok){
            rb.title="undo just this fix (a new forward edit — itself undoable with ⌘Z); the finding re-opens on relint";
            rb.onclick=ev=>{ ev.stopPropagation(); queueRow(tr); PR.pendingCleared.add(probKey(i));
              if(i.compTime!=null) exec("fold.showRange",{t:i.compTime,arm:false}); // navigate only — the revert edit fires next, and its ripple would invalidate an armed pre-revert range
              exec("edit.revert",{id:i.entryId,op:i.resolvedOp}); };
          }
          td3.appendChild(document.createElement("br")); td3.appendChild(rb);
          if(!i.revert.ok){
            rb.disabled=true;
            rb.title=i.revert.reason||"can't revert this entry — use undo";
            const why=document.createElement("span"); why.className="whynot";
            why.textContent=i.revert.reason||"use undo"; td3.appendChild(why);
          } else if(PR.recheck){
            // Mid-undo: this row's "resolved" is the pre-undo lint, and the entry it would
            // revert may be the very edit that just came back off the stack. Don't offer to
            // act on a state we're in the middle of re-reading.
            rb.disabled=true;
            rb.title="re-checking after undo — this row is from the previous lint";
            const why=document.createElement("span"); why.className="whynot";
            why.textContent="re-checking…"; td3.appendChild(why);
          }
        } }
      // A finding on a sped clip offers no edit (lib/fst/sped-clips.ts) and says so.
      const sped=spedOf(i), can=EDIT&&!sped;
      if(EDIT&&sped&&!i.resolved){ const st=document.createElement("span"); st.className="tdtag spedtag"; st.textContent="⏩ sped clip"; st.title=SPED_WHY; td3.appendChild(st); }
      // A cut through the other speaker's sound with no spread on offer gets a one-click
      // "Redact {track}" (op 2): silence their sound on their own track so the clip's clean cut
      // stands. Track-wide and length-preserving; re-lints, the row clears.
      if(can && !i.ignored && isRedact(i)){
        for(const m of i.mutes!){
          const btn=document.createElement("button"); btn.className="redactact"; btn.textContent="Redact "+m.speaker;
          btn.title="silence "+m.speaker+" over their sound at this cut ("+(m.s1-m.s0).toFixed(2)+"s, on their own track) — the clip's speaker keeps playing";
          btn.onclick=ev=>{ ev.stopPropagation(); queueRow(tr); PR.pendingCleared.add(probKey(i));
            exec("edit.redactTrack",{speaker:m.speaker,s0:m.s0,s1:m.s1,okMsg:"redacted "+m.speaker+" over the cut"});
            armResolveListen(i); };
          td3.appendChild(document.createElement("br")); td3.appendChild(btn);
        }
      }
      // …or, the first offer for that kind of row, a spread that parts the two speakers: both
      // stay whole, and a clip edge that sat in the turn follows its speaker.
      if(can && !i.ignored && i.rule==="tau-cut-sound" && i.spreadOut && i.tauId && i.cutEdge){
        const s=i.spreadOut;
        const btn=document.createElement("button"); btn.className="redactact"; btn.textContent="⇄ Spread "+s.first+" first (+"+s.d.toFixed(1)+"s)";
        btn.title="move "+s.second+"'s phrase "+s.d.toFixed(2)+"s later in the sequence so "+s.first+"'s sound ends first and is out of this cut"
          +(i.cutEdge==="start"?", then move this clip's start onto "+s.second+"'s word":"")+" — nothing is silenced; undoable from History";
        btn.onclick=ev=>{ ev.stopPropagation(); queueRow(tr); PR.pendingCleared.add(probKey(i)); exec("edit.spreadOut",i); };
        td3.appendChild(document.createElement("br")); td3.appendChild(btn);
      }
      // A row whose rule worked out where the edge should be (suspect seam: the breath; cut
      // through a sound: the word boundary, the quiet or the dip): one click moves it there. A plain trim, undoable from History.
      if(can && !i.ignored && i.moveEdge){
        const m=i.moveEdge;
        const btn=document.createElement("button"); btn.className="redactact"; btn.textContent="⇥ Move "+m.edge+" (+"+m.by.toFixed(2)+"s)";
        btn.title="move the clip's "+m.edge+" "+m.why+" — "+m.by.toFixed(2)+"s more of the removed audio plays; undoable from History";
        btn.onclick=ev=>{ ev.stopPropagation(); queueRow(tr); PR.pendingCleared.add(probKey(i));
          exec("edit.trim",{tauId:m.tauId,edge:m.edge,toSrcTime:m.toSrcTime,orig:m.edge==="end"?m.toSrcTime-m.by:m.toSrcTime+m.by}); };
        td3.appendChild(document.createElement("br")); td3.appendChild(btn);
      }
      // crosstalk rows offer BOTH sides: redact either speaker over the overlap
      // (word-extended, on that track's own source clock). Editorial pick — listen,
      // then mute whichever voice loses. The rule is mute-aware, so applying either
      // clears the finding on re-lint.
      // Both tau-crosstalk AND tau-continuer carry the same toolkit — per-speaker
      // redacts (both tracks) + spreads. Classification is never perfect, so a
      // continuer that turns out crosstalk-ish still has the spread action; the class
      // only drives the chip/ordering. For a continuer the interloper is just one of
      // the two "Redact {speaker}" buttons (their backchannel).
      if(can && !i.ignored && (i.rule==="tau-crosstalk"||i.rule==="tau-continuer") && Array.isArray(i.mutes)){
        for(const m of i.mutes){
          const btn=document.createElement("button"); btn.className="redactact"; btn.textContent="Redact "+m.speaker;
          btn.title="silence "+m.speaker+" over this overlap (extended to their word boundaries) — the other side keeps playing";
          // …then arm the widened confirmation listen (same as the Silence-filler action —
          // a track redact is length-preserving, so the row's comp span survives the edit).
          btn.onclick=ev=>{ ev.stopPropagation(); queueRow(tr); PR.pendingCleared.add(probKey(i));
            exec("edit.redactTrack",{speaker:m.speaker,s0:m.s0,s1:m.s1,okMsg:"redacted "+m.speaker+" "+fmt(m.s0)+"–"+fmt(m.s1)});
            armResolveListen(i); };
          td3.appendChild(document.createElement("br")); td3.appendChild(btn);
        }
      }
      // ...and SPREAD: de-overlap instead of muting — keep the first speaker in
      // place, move the second's whole phrase after it (paired silence insertion
      // on both track scenes; the overlapped words RESURFACE in the transcript).
      // Two buttons = the two directions; +Ns is the silence injected. Expensive
      // commit (everything downstream shifts), so it takes a few seconds. ★ marks the
      // turn direction (holder / finishing speaker first) — what the batch would apply.
      if(can && !i.ignored && (i.rule==="tau-crosstalk"||i.rule==="tau-continuer"||i.rule==="tau-tight-seam") && Array.isArray(i.spreads)){
        for(const s of i.spreads){
          const btn=document.createElement("button"); btn.className="redactact";
          const turnWay=i.turnFirst===s.first;
          btn.textContent=(turnWay?"★ ":"")+s.first+" ⇄ "+s.second+" +"+s.d.toFixed(1)+"s";
          btn.title=(turnWay?"turn direction ("+(i.turnSub??i.turn)+") — ":"")+"de-overlap: "+s.first+" keeps their timing; "+s.second+"'s phrase moves after it ("+s.d.toFixed(2)+"s inserted on both tracks — both sides stay audible and the overlapped words come back into the transcript)";
          btn.onclick=ev=>{ ev.stopPropagation(); queueRow(tr); PR.pendingCleared.add(probKey(i)); exec("edit.spread",{i,s}); };
          td3.appendChild(document.createElement("br")); td3.appendChild(btn);
        }
      }
      // tau-contiguous-split: one button collapses the whole contiguous RUN, not the
      // clicked seam — only the run head goes over the wire and the server re-derives the
      // extent from the live doc, so a row that has widened since the lint still merges
      // everything, and one whose seam is gone refuses instead of merging a neighbour.
      // Lossless (identical playback), so no listen-first hedge in the title.
      if(can && !i.ignored && i.rule==="tau-contiguous-split" && i.headTauId){
        const btn=document.createElement("button"); btn.className="redactact"; btn.textContent="Merge into 1";
        btn.title="collapse this run of clips into a single tau — same audio, same length, byte-identical playback; undoable from History";
        btn.onclick=ev=>{ ev.stopPropagation(); queueRow(tr); PR.pendingCleared.add(probKey(i)); exec("edit.merge",{i}); };
        td3.appendChild(document.createElement("br")); td3.appendChild(btn);
      }
      // The length-PRESERVING resolve, offered first because when it is available it is
      // strictly better: the pause survives, and two seams become one. Only present when
      // the labeling cleared both silence gates server-side, so the button appearing IS
      // the statement that the swap is room-tone-for-room-tone.
      if(can && !i.ignored && i.rule==="tau-suspect-sliver" && i.tauId && i.absorb){
        const btn=document.createElement("button"); btn.className="redactact";
        btn.textContent="Absorb into "+(i.absorb.side==="prev"?"previous":"next")+" clip";
        btn.title="dissolve this residue and grow the "+(i.absorb.side==="prev"?"previous":"next")
          +" clip by "+(i.absorb.gainS*1000).toFixed(0)+"ms into its own silence — same comp length, "
          +"one seam instead of two, and the pause becomes continuous room tone; undoable from History";
        btn.onclick=ev=>{ ev.stopPropagation(); queueRow(tr); PR.pendingCleared.add(probKey(i)); exec("edit.absorbSliver",{i}); };
        td3.appendChild(document.createElement("br")); td3.appendChild(btn);
      }
      // A trimmed-to-nothing clip: one click deletes the span outright (no spacer —
      // a fully-covered audio tau is removed, so the comp shortens by the sliver).
      // Listen-first wording on purpose: the rule is a suspicion, and a tiny wordless
      // clip is occasionally a breath someone kept.
      // Gated on tauId, not on the row's times: the action resolves the clip's LIVE span
      // from that id (see edit.removeSliver). A row without one can't be acted on safely.
      if(can && !i.ignored && i.rule==="tau-suspect-sliver" && i.tauId){
        const btn=document.createElement("button"); btn.className="redactact";
        const ms=i.durationS!=null?i.durationS*1000
          :(i.compTime!=null&&i.compTimeEnd!=null?(i.compTimeEnd-i.compTime)*1000:0);
        btn.textContent="Remove "+ms.toFixed(0)+"ms clip";
        btn.title="delete this clip — the composition shortens by its length and no spacer is left; undoable from History";
        btn.onclick=ev=>{ ev.stopPropagation(); queueRow(tr); PR.pendingCleared.add(probKey(i)); exec("edit.removeSliver",{i}); };
        td3.appendChild(document.createElement("br")); td3.appendChild(btn);
      }
      // A planned silence trim: one click cuts THIS gap (the row's own edits, re-planned on
      // the server against the live head). Ignore is the other answer — a dismissed gap is
      // left alone by the batch below and by `descript edit silence`.
      if(can && !i.ignored && !i.resolved && i.rule==="tau-silence" && i.srcStart!=null && i.srcEnd!=null){
        const btn=document.createElement("button"); btn.className="redactact";
        btn.textContent="Trim −"+(i.savedS!=null?i.savedS.toFixed(2):"?")+"s";
        btn.title="shorten this gap as the silence op would ("+(i.silenceKind||"cut")+"); undoable from History. Ignore instead to keep the beat — the batch and the CLI op both honour it";
        btn.onclick=ev=>{ ev.stopPropagation(); queueRow(tr); PR.pendingCleared.add(probKey(i)); exec("edit.trimSilenceOne",{i}); };
        td3.appendChild(document.createElement("br")); td3.appendChild(btn);
      }
      // A cut sitting on a narrow seam is repairable rather than merely improvable:
      // extend the flagged face out to its neighbour and the two clips are contiguous, so
      // there is no cut left to sound bad. It is an ordinary trim — the same edit the fold
      // edge-drag commits, with the same server-side overlap guard — just aimed for you.
      // The rule only offers this across a forward-ordered same-ref seam under CLOSE_SEAM_MAX_S,
      // so the button never proposes replaying a stretch of real removed speech.
      if(can && !i.ignored && i.rule==="tau-cut-sound" && i.seamGap!=null
         && i.tauId && (i.seamEdge==="start"||i.seamEdge==="end") && i.seamFrom!=null && i.seamTo!=null){
        const btn=document.createElement("button"); btn.className="redactact";
        btn.textContent="Close seam ("+(i.seamGap*1000).toFixed(0)+"ms)";
        btn.title="extend this clip's "+i.seamEdge+" out to meet the next clip — they become contiguous and the cut is gone; undoable from History";
        btn.onclick=ev=>{ ev.stopPropagation(); queueRow(tr); closeSeam(i); };
        td3.appendChild(document.createElement("br")); td3.appendChild(btn);
      }
      // free fillers get a one-click excision (the interior comp-trim); near fillers
      // get the same button marked listen-first — a human ear overrides the seam
      // suspicion (and those removals calibrate the auto thresholds). Embedded
      // fillers click by construction, so still no button.
      if(can && fillerActionable(i)){
        const near=i.category==="near";
        // Someone talking over it: a cut would take their words too, so no Remove — Silence only.
        if(!i.otherTalking){
        const btn=document.createElement("button"); btn.className="redactact"; btn.textContent="Remove “"+(i.text||"filler")+"”"+(near?" (near)":"");
        btn.title=near?"seam is NOT floor-clean — listen first, then trim if it sounds fine"
          :"trim this free-standing filler out of the clip (the composition shortens by the filler + its tail)";
        btn.onclick=ev=>{ ev.stopPropagation(); removeFiller(i,tr); };
        td3.appendChild(document.createElement("br")); td3.appendChild(btn);
        }
        // …and the length-preserving alternative: silence just the word on the speaker's
        // OWN track (a redact spacer) — the pause stays, the comp doesn't shorten. For
        // fillers whose surrounding beat sounds right and only the word offends.
        if(i.speaker){
          const sb=document.createElement("button"); sb.className="redactact"; sb.textContent="Silence “"+(i.text||"filler")+"”";
          sb.title="silence just the word on "+i.speaker+"'s track — the pause stays (comp length unchanged)";
          sb.onclick=ev=>{ ev.stopPropagation(); silenceFiller(i,tr); };
          td3.appendChild(document.createElement("br")); td3.appendChild(sb);
        }
      }
      // Pre-commit A/B audition (PREVIEW_MIX): hear the mix with/without this redact before
      // committing. Preview-only (writes nothing), so it renders regardless of edit mode.
      exec("preview.addABButton",{td:td3,tr,i});
      // Ignore = persisted dismissal (.fst-ignores/): the finding stops resurfacing across
      // re-lints, and the remove-fillers batch op skips it. Local review state, not a
      // project write — available even without --allow-write.
      // Any row with a source span can be ignored — the span is the finding's
      // stable identity (comp times shift with every upstream edit; source spans
      // don't). Crosstalk, suspect-seam, filler, cut-sound all carry one.
      // A review mark is answered, not ignored — it is not a finding and has no rule to ignore.
      if(!i.mark && i.srcStart!=null && i.srcEnd!=null && !i.resolved){
        const ig=document.createElement("button"); ig.className="ignoreact"; ig.textContent=i.ignored?"Unignore":"Ignore";
        ig.title=i.ignored?"bring this finding back into the problems list"
          :"dismiss this finding permanently (persisted — survives re-lints; review under the “ignored” chip)";
        ig.onclick=ev=>{ ev.stopPropagation(); exec("edit.ignore",{i,on:!i.ignored}); };
        if(!td3.querySelector("button")) td3.appendChild(document.createElement("br"));
        td3.appendChild(ig);
      }
      // Questions on this row: one line each, under the row's own actions, of record-only choice chips + a note. Keys 1..9
      // toggle the CURRENT row's first question (main.ts keymap). Not gated on EDIT — it never
      // edits the doc.
      for(const q of qs) renderQ(td3,tr,q);
      tr.appendChild(td3);
      if(i.compTime!=null){ const k=PROBNAV.length; PROBNAV.push({i:i,tr:tr}); tr.onclick=()=>exec("problems.jump",k);
        // …and the same row as a fold-lane marker. Published, not queried: the fold owns no
        // lint knowledge, so the lane shows exactly this filtered+sorted set for free.
        if(shown!=null) PR.markers.push({t:shown,nav:k,err:i.severity==="error"||rowTier(i)==="fix",rule:i.rule,label:typeLabel(i)}); }
      // right-click → copy a compact fixture locator (only rows with a source range,
      // i.e. filler candidates) so a wrong one can be carved into a test fixture.
      if(i.srcStart!=null && i.srcEnd!=null){ tr.style.cursor="context-menu";
        tr.oncontextmenu=e=>{ e.preventDefault(); copyLocator(i); }; }
      body.appendChild(tr);
    }
    // Re-anchor the cursor by identity in the fresh list. Three cases: the finding
    // is still visible → highlight follows it (no audio jump — the head stays where
    // the user is working); it's gone from LINT, newly ignored, or pendingCleared
    // (just acted on, awaiting relint — the row is filtered out above but stale
    // LINT still lists it as open) → tombstone in its time-slot until the user
    // moves; it's merely chip-filtered out → deselect quietly (it re-anchors when
    // the chip comes back).
    if(PR.curSel){
      const key=probKey(PR.curSel);
      const hit=PROBNAV.findIndex(e=>probKey(e.i)===key);
      if(hit>=0){ PR.probIdx=hit; PR.curSel=PROBNAV[hit].i; PROBNAV[hit].tr.classList.add("current"); }
      else {
        const inLint=PR.rows.find(x=>probKey(x)===key);
        if(!inLint||inLint.ignored||PR.pendingCleared.has(key)) insertTombstone(body,inLint);
      }
    }
    document.querySelectorAll<HTMLElement>("#probtable th").forEach(th=>{ const key=th.dataset.sort; if(!key)return;
      const base=(th.textContent||"").replace(/[ ▲▼]+$/,"");
      th.textContent=base+(key===PR.sort.key?(PR.sort.dir>0?" ▲":" ▼"):""); });
    // PR.markers was just rebuilt — repaint the fold so its marker lane tracks the list.
    exec("fold.repaint");
  }

  // ── History view (edit-history slice 2) ────────────────────────────────────
  // A pure render of GET /history: the action log + ignore rows, newest first,
  // provenance per row. Fetched fresh on every render (the log changes with every
  // edit; the feed is small). Rows reuse the table chrome; no PROBNAV membership —
  // F8 walking stays a problems-list concept.
  function renderHistory(){
    fetch(u("/history?comp="+encodeURIComponent(V.comp))).then(r=>{
      if(!r.ok) throw new Error("HTTP "+r.status);
      return r.json();
    }).then(d=>{
      if(PR.view!=="history") return;   // toggled off while the fetch was in flight
      const entries: HistoryRow[]=d.entries||[];
      const tt=A("#probtitle"); if(tt) tt.textContent=entries.length+" action"+(entries.length!==1?"s":"")+" · newest first";
      const body=A("#probbody"); if(!body) return; body.innerHTML="";
      PROBNAV.length=0; PR.probIdx=-1; tombstoneTr=null; clearTombstone();
      for(const e of entries){
        const tr=document.createElement("tr");
        tr.dataset.kind=e.kind; if(e.compTime!=null) tr.dataset.t=(+e.compTime).toFixed(2);
        if(e.compTime!=null) tr.className="jump";
        else tr.title="no timeline position — this span no longer plays in the comp (cut or silenced), so there's nowhere to jump";
        // provenance as glyph + colour, never colour alone: ✓ resolve · ✎ manual · ✗ ignore
        const g=e.kind==="resolve"?["✓","#8fc7ff","edit resolved a finding"]:e.kind==="ignore"?["✗","#d9a94e","dismissed (ignore store)"]:["✎","#9ad98f","manual edit (action log)"];
        const td0=document.createElement("td"); td0.className="c-sev";
        td0.innerHTML='<span class="sevg" style="color:'+g[1]+'" title="'+g[2]+'">'+g[0]+'</span>'; tr.appendChild(td0);
        const td1=document.createElement("td"); td1.className="c-time";
        // Composition time (episode position) — what you review a history row BY, and the
        // click-jump target below. Matches the Problems table's c-time. The wall-clock (the
        // server's newest-first sort axis) moves to the tooltip. "–" when this span no longer
        // plays in the comp (cut/silenced) — nothing to jump to.
        td1.textContent=e.compTime!=null?fmt(e.compTime).replace(/\.\d+$/,""):"–";
        td1.title=(e.at?"recorded "+fmtWhen(e.at):"")+(e.at?" · "+e.at:""); tr.appendChild(td1);
        const td2=document.createElement("td"); td2.className="c-type";
        const tg=document.createElement("span"); tg.className="tdtag"; tg.textContent=e.op; td2.appendChild(tg); tr.appendChild(td2);
        const td3=document.createElement("td"); td3.className="c-msg";
        const ms=document.createElement("span"); ms.textContent=e.message; td3.appendChild(ms);
        if(EDIT&&e.entryId&&e.revert){
          const rb=document.createElement("button"); rb.className="ignoreact"; rb.textContent="↩ revert";
          td3.appendChild(document.createElement("br")); td3.appendChild(rb);
          if(e.revert.ok){ rb.title="undo just this action (a new forward edit — itself undoable with ⌘Z)";
            rb.onclick=ev=>{ ev.stopPropagation(); queueRow(tr);
              // jump the view to the spot first, so the change is visible where it lands
              // (navigate only — the revert edit fires next; see the lint-row revert above)
              if(e.compTime!=null) exec("fold.showRange",{t:e.compTime,arm:false});
              exec("edit.revert",{id:e.entryId,op:e.op}); }; }
          else {
            // A disabled button that LOOKS identical to an enabled one reads as broken —
            // grey it (CSS) and put the guard's reason inline, not just in the tooltip.
            rb.disabled=true; rb.title=e.revert.reason||"can't revert this entry — use undo";
            const why=document.createElement("span"); why.className="whynot";
            why.textContent=e.revert.reason||"use undo"; td3.appendChild(why);
          }
        }
        if(e.kind==="ignore"&&e.rule&&e.s0!=null&&e.s1!=null){
          const ub=document.createElement("button"); ub.className="ignoreact"; ub.textContent="Unignore";
          ub.title="bring this finding back into the problems list";
          ub.onclick=ev=>{ ev.stopPropagation(); queueRow(tr);
            exec("edit.ignore",{i:{rule:e.rule,speaker:e.speaker,srcStart:e.s0,srcEnd:e.s1,runStart:e.run?e.run[0]:undefined,runEnd:e.run?e.run[1]:undefined,text:e.message} as FindingRowLike,on:false}); };
          td3.appendChild(document.createElement("br")); td3.appendChild(ub);
        }
        tr.appendChild(td3);
        if(e.compTime!=null) tr.onclick=()=>exec("fold.showRange",{t:e.compTime!});
        body.appendChild(tr);
      }
    }).catch(()=>{
      // A 404 here is the version-skew signature: the bundle rebuilds per request but
      // /history is a server route — an old server process serves a new client. Say so
      // instead of a silent empty table.
      if(PR.view!=="history") return;
      const tt=A("#probtitle"); if(tt) tt.textContent="history unavailable — the server predates this view (restart fst-serve)";
      const body=A("#probbody"); if(body) body.innerHTML="";
    });
  }

  // The tombstone row: the just-acted-on finding, held in its time-slot, greyed and
  // struck through with a "✓ resolved" / "✗ ignored" tag. No buttons, not clickable,
  // not in PROBNAV — it exists so the list can't reflow under the cursor mid-triage,
  // and it vanishes the moment the user navigates (setCurProb → clearTombstone).
  function insertTombstone(body: HTMLElement, inLint: LintRowLike | null | undefined){
    if(!PR.curSel) return;   // narrowing guard — the sole caller only reaches here inside `if(PR.curSel)` (provably non-null); behaviour-neutral
    const tr=document.createElement("tr"); tr.className="tombstone current";
    const td0=document.createElement("td"); td0.className="c-sev"; tr.appendChild(td0);
    const td1=document.createElement("td"); td1.className="c-time";
    td1.textContent=PR.curSel.compTime!=null?fmt(PR.curSel.compTime).replace(/\.\d+$/,""):"–"; tr.appendChild(td1);
    const td2=document.createElement("td"); td2.className="c-type";
    const tg=document.createElement("span"); tg.className="tdtag"; tg.textContent=typeLabel(PR.curSel); td2.appendChild(tg); tr.appendChild(td2);
    const td3=document.createElement("td"); td3.className="c-msg";
    const ms=document.createElement("span"); ms.className="tsmsg"; ms.textContent=PR.curSel.message as string; td3.appendChild(ms);
    const st=document.createElement("span"); st.className="tdtag tsdone";
    const wasIgnored=!!(inLint&&inLint.ignored);
    st.textContent=wasIgnored?"✗ ignored":"✓ resolved"; td3.appendChild(st);
    // an edit resolved it (not an ignore) and undo is available → offer it right here,
    // before the user moves on. It's the GLOBAL undo (last edit) — which, standing on
    // a fresh tombstone, is the edit that resolved this finding.
    if(!wasIgnored&&EDIT&&SY.editAvail.undo){
      const ub=document.createElement("button"); ub.className="ignoreact"; ub.textContent="↩ undo";
      ub.title="undo the last edit — brings this finding back";
      ub.onclick=ev=>{ ev.stopPropagation(); exec("edit.undo"); };
      td3.appendChild(document.createElement("br")); td3.appendChild(ub);
    }
    tr.appendChild(td3);
    // hold the episode-time slot: before the first open row later than this finding
    const nxt=PROBNAV.find(e=>e.i.compTime!=null&&PR.curSel!.compTime!=null&&e.i.compTime>PR.curSel!.compTime);
    body.insertBefore(tr,nxt?nxt.tr:null);
    tombstoneTr=tr;
  }
  // copy a one-line JSON fixture locator for a problem row → feeds scripts/snap-gen-fixtures.ts
  function copyLocator(i: LintRowLike){
    const loc={project:projectId(), speaker:i.speaker||"", s0:+(+i.srcStart!).toFixed(3), s1:+(+i.srcEnd!).toFixed(3), text:i.text||""};
    const str=JSON.stringify(loc);
    const done=()=>{ const h=A("#hint"); if(h){ h.style.color="#7fd6a0"; h.textContent="copied locator · "+str; setTimeout(()=>{ h.textContent=""; h.style.color=""; },3000); } };
    if(navigator.clipboard&&navigator.clipboard.writeText) navigator.clipboard.writeText(str).then(done).catch(()=>window.prompt("fixture locator",str));
    else window.prompt("fixture locator",str);
  }
  // jump from the Problems table: zoom both timelines in + center on the problem. The
  // geometry+draw body (compToX/relayout/segAtBiasAfter/draw/drawSrc — all owned by widgets/fold.ts)
  // lives behind the fold.showRange command; this widget only fires it with the {t,tEnd} it holds.
  function jumpToProblem(t: number | null | undefined, tEnd: number | null | undefined, finding?: LintRowLike){
    // Positions come from the LIVE timeline, not the row's stored compTime — see liveCompTime.
    if(finding){ const lt=liveCompTime(finding); if(lt!=null){ const le=liveCompTime(finding,true); t=lt; tEnd=le??tEnd; } }
    if(t==null) return;   // PROBNAV entries always carry a compTime (only jumpable rows are pushed) — narrow for the typed ShowRangeArg; behaviour-neutral
    exec("fold.showRange",{t,tEnd:tEnd==null?undefined:tEnd,finding});   // the row rides along as the armed range's provenance (registry.AudSource "lint")
  }

  /** The sped clip the finding is on, or null: the clips it names, else the one under its time. */
  function spedOf(i: LintRowLike){ return spedClipOf(V.segs,{tauIds:[i.tauId,i.headTauId,i.moveEdge?.tauId],t0:i.compTime,t1:i.compTimeEnd}); }

  /** The ONE primary action a finding offers — the same thing its main button does. Exported
   *  as a label so the keys panel can NAME it live (`x` reads "close seam (310ms)" when a
   *  closable loud cut is armed, "remove filler" on a filler), instead of documenting one
   *  rule's action and silently no-opping on every other. null = no single action. */
  function armedAction(i: LintRowLike | null | undefined): { label: string; run: () => void } | null {
    if(!EDIT||!i||i.ignored||i.resolved||spedOf(i)) return null;
    if(fillerActionable(i)) return i.otherTalking
      ? { label:"silence filler (other speaker is talking — length kept)", run:()=>silenceFiller(i) }
      : { label:"remove filler (comp shortens)", run:()=>removeFiller(i) };
    // x prefers ABSORB on a sliver that has one: it is the better resolve, and the whole
    // point of promoting it to its own chip is that you can walk that tier with x alone.
    if(i.rule==="tau-suspect-sliver"&&i.tauId&&i.absorb){
      return { label:"absorb into "+(i.absorb.side==="prev"?"previous":"next")+" clip",
        run:()=>{ PR.pendingCleared.add(probKey(i)); exec("edit.absorbSliver",{i}); } }; }
    if(i.rule==="tau-suspect-sliver"&&i.tauId){
      const ms=i.durationS!=null?i.durationS*1000:0;
      return { label:"remove "+ms.toFixed(0)+"ms clip", run:()=>{ PR.pendingCleared.add(probKey(i)); exec("edit.removeSliver",{i}); } }; }
    if(i.rule==="tau-cut-sound"&&i.seamGap!=null&&i.tauId&&(i.seamEdge==="start"||i.seamEdge==="end")&&i.seamFrom!=null&&i.seamTo!=null)
      return { label:"close seam ("+(i.seamGap*1000).toFixed(0)+"ms)", run:()=>closeSeam(i) };
    if(i.rule==="tau-silence"&&i.srcStart!=null&&i.srcEnd!=null)
      return { label:"trim silence (−"+(i.savedS!=null?i.savedS.toFixed(2):"?")+"s)", run:()=>{ PR.pendingCleared.add(probKey(i)); exec("edit.trimSilenceOne",{i}); } };
    return null;
  }
  /** Close the seam under a loud cut, clearing BOTH of its faces — a seam has two, and
   *  closing it from either side resolves both. The edit itself re-resolves the geometry
   *  from the live segments (edit.closeSeam), so the row's lint-time numbers are only ever
   *  used to name the clip and the edge. */
  function closeSeam(i: LintRowLike){
    PR.pendingCleared.add(probKey(i));
    for(const r of PR.rows){
      if(r===i||r.rule!=="tau-cut-sound"||r.seamFrom==null||r.seamTo==null) continue;
      if(Math.abs(r.seamFrom-(i.seamTo as number))<1e-6&&Math.abs(r.seamTo-(i.seamFrom as number))<1e-6)
        PR.pendingCleared.add(probKey(r));
    }
    exec("edit.closeSeam",{i});
  }

  // ── batch "Remove all" (the pool-chip fire button) ────────────────────
  // Two-click arm/fire instead of confirm() (a native dialog would block the page).
  const POOL_CHIPS: Record<string, string>={"auto-filler":"auto","seam-safe":"seam-safe","word-safe":"word-safe","tau-filler":"near-word"};
  // removeArm ({key,timer} — the armed pool chip awaiting its confirming click) carries a live
  // setTimeout handle, so it stays OUT of the JSON-ish store. In main.ts it rode on the shared `ux`
  // holder; its only two consumers (disarmRemoveAll/updateRemoveAll) both moved here, so it is now
  // this widget's own holder — still accessed as ux.removeArm to keep those bodies verbatim.
  const ux: { removeArm: { key: string; timer: ReturnType<typeof setTimeout> } | null } = { removeArm: null };
  function disarmRemoveAll(){ if(ux.removeArm){ clearTimeout(ux.removeArm.timer); ux.removeArm=null; } }
  /** The visible sliver rows this batch would delete: open (not ignored, not already
   *  resolved) and still carrying a clip id. Ignoring a row is how you keep it — the
   *  supervised path is filter to slivers, listen, Ignore the keepers, Remove all. */
  function sliverBatch(rows: LintRowLike[]): string[] {
    return rows.filter(r=>r.rule==="tau-suspect-sliver"&&!r.ignored&&!r.resolved&&r.tauId)
               .map(r=>r.tauId as string);
  }
  function updateRemoveAll(rows: LintRowLike[]){
    const b=A("#removeAllBtn"); if(!b) return;
    // Sliver batch — its own arm/fire, sharing this button and the pool batch's two-click
    // idiom. Offered only when the visible list is slivers ONLY, so "Remove all" can never
    // mean "and some other rule's rows too": narrowing the filter IS the safety mechanism.
    const sl=sliverBatch(rows);
    // Resolve slivers — the push-button path: every open sliver in the comp by its verdict
    // (absorb, delete stubs, dismiss harmless silence; listen rows untouched). Offered when the
    // view is slivers only and NOT narrowed to one tier — a soloed tier keeps "Remove all"
    // for supervised work on exactly what's shown (the listen queue, typically).
    const open=rows.filter(r=>r.rule==="tau-suspect-sliver"&&!r.ignored&&!r.resolved);
    const n=(a: string)=>open.filter(r=>r.sliverAction===a).length;
    const doable=n("absorb")+n("delete")+n("keep");
    if(EDIT&&doable>0&&rows.every(r=>r.rule==="tau-suspect-sliver")){
      const armKey="resolve-slivers:"+doable;
      const armed=ux.removeArm&&ux.removeArm.key===armKey;
      if(!armed) disarmRemoveAll();
      const parts=[["absorb","absorb"],["delete","delete"],["keep","keep"]].filter(([a])=>n(a)>0).map(([a,w])=>n(a)+" "+w);
      b.style.display=""; b.disabled=false;
      b.textContent=armed?("really resolve "+doable+"?"):("Resolve slivers: "+parts.join(" · ")+(n("listen")?" · "+n("listen")+" to listen":""));
      b.classList.toggle("armed",!!armed);
      b.title="one commit, one undo: absorb build gaps (length kept), delete orphan trim stubs (<50ms), dismiss harmless silences (they move behind the ignored chip). ♪ listen rows are left for you. Ignored rows are never touched.";
      b.onclick=function(){
        if(ux.removeArm&&ux.removeArm.key===armKey){ disarmRemoveAll(); exec("edit.resolveSlivers"); renderProbs(); return; }
        disarmRemoveAll();
        ux.removeArm={key:armKey,timer:setTimeout(function(){ disarmRemoveAll(); renderProbs(); },4000)};
        renderProbs();
      };
      return;
    }
    // Trim silences — every un-dismissed tau-silence row as one commit (what the CLI op
    // would do, minus the gaps you ignored). Offered only when the visible list is silence
    // rows ONLY, same safety as the sliver batches: narrowing the filter is the mechanism.
    const silOpen=rows.filter(r=>r.rule==="tau-silence"&&!r.ignored&&!r.resolved);
    if(EDIT&&silOpen.length>0&&rows.every(r=>r.rule==="tau-silence")){
      const armKey="trim-silence:"+silOpen.length;
      const armed=ux.removeArm&&ux.removeArm.key===armKey;
      if(!armed) disarmRemoveAll();
      let saved=0; for(const r of silOpen) if(r.savedS!=null) saved+=r.savedS;
      b.style.display=""; b.disabled=false;
      b.textContent=armed?("really trim "+silOpen.length+"?"):("Trim silences: "+silOpen.length+" · −"+saved.toFixed(1)+"s");
      b.classList.toggle("armed",!!armed);
      b.title="one commit, one undo: shorten every listed gap as the silence op would. Ignore the beats you want to keep first — ignored rows are never touched, here or by `descript edit silence`.";
      b.onclick=function(){
        if(ux.removeArm&&ux.removeArm.key===armKey){ disarmRemoveAll(); exec("edit.trimSilence"); renderProbs(); return; }
        disarmRemoveAll();
        ux.removeArm={key:armKey,timer:setTimeout(function(){ disarmRemoveAll(); renderProbs(); },4000)};
        renderProbs();
      };
      return;
    }
    if(EDIT&&sl.length>0&&rows.every(r=>r.rule==="tau-suspect-sliver")){
      const armKey="sliver:"+sl.length;
      const armed=ux.removeArm&&ux.removeArm.key===armKey;
      if(!armed) disarmRemoveAll();
      let secs=0; for(const r of rows) if(r.durationS!=null) secs+=r.durationS;
      const kept=rows.length-sl.length;
      b.style.display=""; b.disabled=false;
      b.textContent=armed?("really remove "+sl.length+"?")
        :("Remove all "+sl.length+" ("+secs.toFixed(1)+"s)"+(kept>0?" · "+kept+" kept":""));
      b.classList.toggle("armed",!!armed);
      b.title="delete every visible sliver as ONE commit (one undo) — Ignore rows first to keep them; clips are sent by id, so nothing shifts underneath the batch";
      b.onclick=function(){
        if(ux.removeArm&&ux.removeArm.key===armKey){ disarmRemoveAll(); exec("edit.removeSliverAll",{tauIds:sl}); renderProbs(); return; }
        disarmRemoveAll();
        ux.removeArm={key:armKey,timer:setTimeout(function(){ disarmRemoveAll(); renderProbs(); },4000)};
        renderProbs();
      };
      return;
    }
    // batch fires only when a group chip is cycled to a SPECIFIC batchable tier
    // (never on its "all" stop, never on the crosstalk tiers — those need a manual
    // per-overlap pick). rows[] passed in is already that tier's visible set.
    const poolKey=(PR.typeSel&&POOL_CHIPS[PR.typeSel])?PR.typeSel:null;
    // Default batch = high + rescued (graduated 2026-07-15). Low-conf rows sit a tier down
    // (Info), so a filler type soloed there is all low: that is the supervised low batch —
    // listen, Ignore the keepers, Remove all the rest. The conf rides the request.
    const allLow=rows.length>0&&rows.every(function(r){ return rowConf(r)==="low"; });
    const conf=allLow?"low":null;
    // A filler someone is talking over is never batch-CUT (the server skips it too): it stays
    // in the list for Silence.
    const under=rows.filter(function(r){ return !!r.otherTalking; }).length;
    const hi=(allLow?rows:rows.filter(function(r){ return rowConf(r)!=="low"; })).filter(function(r){ return !r.otherTalking; });
    if(!EDIT||!poolKey){ b.style.display="none"; disarmRemoveAll(); return; }
    if(hi.length===0){ // pool soloed but nothing batchable — say why instead of vanishing
      disarmRemoveAll();
      b.style.display=""; b.disabled=true; b.classList.remove("armed");
      b.textContent="pool clear";
      b.title="nothing batchable in this view";
      b.onclick=null;
      return;
    }
    b.disabled=false;
    let secs=0; hi.forEach(function(r){ if(r.srcStart!=null&&r.srcEnd!=null) secs+=r.srcEnd-r.srcStart; });
    b.style.display="";
    const armKey=poolKey+":"+(conf||"all");
    const armed=ux.removeArm&&ux.removeArm.key===armKey;
    if(!armed) disarmRemoveAll(); // armed on a different chip/conf — a filter change unarms
    const lowN=rows.length-hi.length-under;
    const lowNote=(lowN>0?(" · "+lowN+" low-conf stay"):"")+(under>0?(" · "+under+" under the other speaker stay"):"");
    b.textContent=armed?("really remove "+hi.length+"?"):("Remove all "+hi.length+" ("+secs.toFixed(1)+"s)"+(conf?" · "+conf+" only":"")+lowNote);
    b.classList.toggle("armed",!!armed);
    b.title="batch-apply every visible “"+chipLabel(poolKey)+"” row as ONE commit (one undo) — Ignore rows first to keep them";
    b.onclick=function(){
      if(ux.removeArm&&ux.removeArm.key===armKey){ disarmRemoveAll(); exec("edit.removePool",{pool:POOL_CHIPS[poolKey],n:hi.length,conf}); renderProbs(); return; }
      disarmRemoveAll();
      ux.removeArm={key:armKey,timer:setTimeout(function(){ disarmRemoveAll(); renderProbs(); },4000)};
      renderProbs();
    };
  }

  // ── filler triage actions (button + hotkey share these) ─────────────────────
  // fillerActionable mirrors the Remove-button gate; silencing additionally needs the
  // speaker (the redact targets THEIR track). srcStart/srcEnd are the raw label span on
  // the track's own source clock — exactly what edit.redactTrack's default coord takes,
  // and the span the tau-filler rule keys on, so the row clears on re-lint.
  function fillerActionable(i: LintRowLike): boolean {
    return !i.ignored && i.rule==="tau-filler" && (i.category==="free"||i.category==="near") && !!rowTrackSpan(i);
  }
  function trOf(i: LintRowLike): HTMLTableRowElement | null {
    const k=probKey(i); const hit=PROBNAV.find(e=>probKey(e.i)===k); return hit?hit.tr:null;
  }
  function removeFiller(i: LintRowLike, tr?: HTMLTableRowElement | null){
    const row=tr??trOf(i); if(row) queueRow(row);
    PR.pendingCleared.add(probKey(i)); exec("edit.fillerCut",i);
  }
  // Post-resolve confirmation listen, shared by every LENGTH-PRESERVING row action (Silence
  // filler, crosstalk/continuer Redact {speaker}) — the mirror of Remove's reseatAtSeam. A
  // redact inserts a gain:0 spacer on one track: comp times don't move, so the finding's own
  // COMP span is still valid after the edit. Arm it widened (span edges ± AUD_ROLL via
  // aud-policy.widenSpan — the exact span stays visible as the bright core) once the
  // optimistic re-derive has landed, so the next Space plays the seam in context instead of
  // leaving the user to hunt for it.
  function armResolveListen(i: LintRowLike){
    const c0=i.compTime, c1=i.compTimeEnd;
    if(c0==null) return;
    setTimeout(function(){ exec("aud.arm",{c0:c0,c1:(c1!=null&&c1>c0)?c1:c0,source:"splice",widen:true}); },0);
  }
  function silenceFiller(i: LintRowLike, tr?: HTMLTableRowElement | null){
    const row=tr??trOf(i); if(row) queueRow(row);
    PR.pendingCleared.add(probKey(i));
    const ts=rowTrackSpan(i); if(!ts) return;
    exec("edit.redactTrack",{speaker:ts.speaker,s0:ts.t0,s1:ts.t1,okMsg:"silenced “"+(i.text||"filler")+"” (space kept)"});
    armResolveListen(i);
  }

  const widget: Widget = {
    id: "problems",
    mount(_ctx: Ctx){},   // no canvas of its own; the only draw path (jumpToProblem) is delegated to fold.showRange
    commands: [
      { id:"problems.next", run(){ stepProblem(1); } },
      { id:"problems.prev", run(){ stepProblem(-1); } },
      // 1..9 on the current row's first question: a checkbox toggles (stay — tick another);
      // a one-answer question picks and moves on to the next row.
      { id:"problems.answerMark", run(k){ const i=questionRow(); const q=rowQs(i)[0]; if(!i||!q) return;
          const c=q.choices[Number(k)-1]; if(c==null) return;
          saveAnswer(q,pressed(q,c),q.answerNote||"").then(()=>{ const tr=trOf(i); if(tr) paintQ(tr,q); buildChips();
            if(!q.multi&&q.answer.length) stepProblem(1); }).catch(markFailed); } },
      // the `#…&q=<set>` deep link: open the panel on that set's questions
      { id:"problems.showQuestions", run(set){ PR.qOnly=true; PR.qSet=set&&PR.questionSets.some(x=>x.set===set)?set:""; PR.qOpen=false; buildChips(); renderProbs(); } },
      { id:"problems.jump", run(arg){ setCurProb(Number(arg)); } },   // setCurProb by index (row click routes here)
      // The Ignore button and the pool-chip fire button exec edit.ignore / edit.removePool
      // (edits-controller) directly — no problems.* alias hop.
      // x / m on the ARMED finding (playback.audFinding — same gate as `i`, never the
      // panel cursor). No-ops unless the armed row is an actionable filler (+speaker for m).
      { id:"problems.removeArmed", run(){ const i=PB.audFinding; if(!EDIT||!i||!fillerActionable(i)||i.otherTalking||spedOf(i)) return; removeFiller(i); } },
      // x — the armed finding's PRIMARY action, whatever it is for that rule.
      { id:"problems.actArmed", run(){ armedAction(PB.audFinding)?.run(); } },
      { id:"problems.silenceArmed", run(){ const i=PB.audFinding; if(!EDIT||!i||!fillerActionable(i)||!i.speaker||spedOf(i)) return; silenceFiller(i); } },
    ],
  };
  /** The row the digit keys answer: the armed finding, else the panel cursor. */
  function questionRow(): LintRowLike | null { const a=PB.audFinding;
    if(a){ const k=probKey(a); const fresh=PROBNAV.find(e=>probKey(e.i)===k)?.i??a; if(rowQs(fresh).length) return fresh; } const c=PR.probIdx>=0?PROBNAV[PR.probIdx]?.i:null; return c&&rowQs(c).length?c:null; }
  return { widget, loadLint, renderProbs, buildChips, armedActionLabel: ()=>armedAction(PB.audFinding)?.label ?? null, hasQuestion: ()=>questionRow()!==null };
}
