// client/widgets/problems.ts — the Problems panel: draws the list and sends what is pressed.
//
// What it shows and decides is in lib/fst, tested without a page: which rows, their kinds and the
// batch (row-list.ts), what a row offers (row-offer.ts) and sends (row-command.ts), what it looks like
// (row-model.ts), where the cursor goes (row-cursor.ts), what to do with an answer (lint-reply.ts).
// Here: the fetches, the DOM, and the clicks.
//
// Owns the PR store slice, plus two DOM handles kept out of the store: PROBNAV (each row you can walk
// to, with its <tr>) and the tombstone <tr>. main.ts calls loadLint / renderProbs / buildChips.
// Everything outside the panel goes through exec() (../registry.js): edits, the fold, the A/B preview.

import { outOf } from "../../lib/coordinate-clock.js";
import type { CompT } from "../../lib/clock-types.js";
import { pieceIn } from "../../lib/fst/layout.js";
import { store } from "../store.js";
import { rowClipSpan, type LintRowLike } from "../store.js";
import { exec, type Widget, type Ctx } from "../registry.js";
import { fmtWhen, bootMark } from "../util.js";
import { A } from "../dom.js";
import { showHint } from "../hint.js";
import { u } from "../mount.js";
import { apiPost } from "../api.js";
import type { HistoryRow, LintResponse } from "../../lib/fst/routes.js";
import { rowOfDismissal } from "../../lib/fst/row-state.js";
import type { RowQuestion } from "../../lib/fst/marks.js";
import type { KeptSegment } from "../../lib/fst/types.js";
import { rowOffer, type RowActionSpec, type RowOffer } from "../../lib/fst/row-offer.js";
import { clearedWith, onSpedClip, rowCommand } from "../../lib/fst/row-command.js";
import { PANEL } from "../../lib/fst/row-policy.js";
import { batchOffer, chipModel, panelRows, placeOf, probKey, questionsOf, rowTier, typeLabel, type BatchOffer, type BatchWrite } from "../../lib/fst/row-list.js";
import { joinCuts } from "../../lib/fst/cut-rows.js";
import { twoPress } from "../../lib/fst/two-press.js";
import { reanchor, rowNow, stepTarget } from "../../lib/fst/row-cursor.js";
import { lintIsCurrent } from "../../lib/fst/page-sync.js";
import { afterRowChange, historyFailed, lintFailed, lintReplies, type Asked, type Shown } from "../../lib/fst/lint-reply.js";
import { historyLines } from "../../lib/fst/history-lines.js";
import { historyRowModel, historyRunModel, rowModel, tombstoneModel, type RowModel } from "../../lib/fst/row-model.js";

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
function liveCompTime(i: LintRowLike, end = false): CompT | null {
  if(!i.tauId) return null;
  const s=store.state.view.segs.find((g): g is KeptSegment=>g.type==="kept"&&g.tauId===i.tauId);
  if(!s) return null;
  // The span on the CLIP clock only (rowClipSpan) — a track-time span is a different axis
  // from the clip's sourceStart and gets the clip-edge fallback below, by declared clock
  // rather than by happening to fall outside the clip.
  const cs = rowClipSpan(i);
  const src = cs ? (end ? cs.s1 : cs.s0) : null;
  // No usable offset, or one outside this clip's own source span (a stale or
  // different-clock value): fall back to the clip's edges, which are still correct.
  // A row about one EDGE of the clip (tau-cut-sound's cutEdge) is at that edge: a cut at the
  // clip's end is not at its start.
  if(src==null||src<s.sourceStart||src>s.sourceEnd)
    return (i.cutEdge ? i.cutEdge==="end" : end) ? s.outEnd : s.outStart;
  return outOf(pieceIn(s),src);
}

export interface ProblemsDeps {
  /** mark a row queued + disable its buttons while an edit is in flight (main.ts queueRow) */
  queueRow: (tr: HTMLElement) => void;
  /** --allow-write is on (main.ts EDIT = ALLOWWRITE); fixed at boot */
  EDIT: boolean;
  /** CURRENT project id, for the fixture-locator copy — a getter (not a frozen string):
   *  the project picker swaps projects live via POST /load without a reload, so a boot-time
   *  const would stamp the OLD id after a switch (the sync state has it). */
  projectId: () => string;
  /** the build-time hesitation lexicon (BOOT.hesitations) */
  hesitations: string[];
}

export interface ProblemsWidget {
  widget: Widget;
  loadLint: () => void;
  rowChanged: () => void;
  renderProbs: () => void;
  buildChips: () => void;
  /** What the armed finding lets you do (null = nothing armed): the keys panel lights and names
   *  f / m / x from it. */
  armedOffer: () => RowOffer | null;
  /** the current row carries a question — the digit keys answer it */
  hasQuestion: () => boolean;
}

export function createProblems(deps: ProblemsDeps): ProblemsWidget {
  const { queueRow, EDIT } = deps;
  const projectId = deps.projectId;   // live getter — read at copy time, not frozen at boot
  const PR = store.state.problems;
  const V = store.state.view;
  const SY = store.state.sync;
  const PB = store.state.playback; // the armed band's own finding (audFinding) is what the f/m/x keys act on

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
  const listed=(): LintRowLike[] => PROBNAV.map(e=>e.i);
  function stepProblem(dir: 1 | -1){ if(!PROBNAV.length)return;
    setCurProb(stepTarget(listed(),PR.probIdx,PR.curSel,dir,PR.sort,HES)); }
  const HES: ReadonlySet<string>=new Set(deps.hesitations);
  // ── questions (lib/fst/marks.ts, docs/questions.md) ───────────────────────────
  // A question rides on a row (`questions`): on the lint finding it is about, or on a row of
  // its own at a track point. Its answer buttons sit with the row's action buttons but only
  // RECORD (dashed outline; nothing is edited) — saved at once to <set>.feedback.json.
  /** the row's questions, narrowed to the set the question view is showing */
  function rowQs(i: LintRowLike | null | undefined): RowQuestion[] { return questionsOf(i,PR.qSet); }
  function qAnswered(q: RowQuestion){ return q.answer.length>0||!!q.answerNote; }
  /** Save one question's whole answer. Updates the question in place so a re-render keeps it
   *  without waiting for the next /lint, and the set's tally with it. */
  function saveAnswer(q: RowQuestion, choices: string[], note: string): Promise<void>{
    const was=qAnswered(q);
    return apiPost("/marks/feedback",{set:q.set,id:q.id,choices,note,projectId:projectId()})
      .then(()=>{
        q.answer=choices.slice(); q.answerNote=note||undefined;
        const sum=PR.questionSets.find(x=>x.set===q.set); if(sum) sum.answered+=(qAnswered(q)?1:0)-(was?1:0);
        rowChanged(); }); }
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
  /** Clear (archive) a whole question set — two presses, like Remove all. */
  const clearPress=twoPress(()=>buildChips());
  function clearSet(set: string){
    apiPost("/marks/clear",{set,projectId:projectId()}).then(()=>{
      PR.qOnly=false; PR.qSet=""; PR.qOpen=false; loadLint(); }).catch(markFailed);
  }
  // ── triage model (docs/fst-triage-design.md): View · Tier · Type ──────────────
  // View = which list (to do / done / history). Tier = how urgent (server-stamped, low
  // confidence already folded in). Type = one type within the tier, or all of them.
  const TIERS: { id: "fix"|"check"|"info"|"all"; glyph: string; label: string; tip: string }[] = [
    { id:"fix",   glyph:"▲", label:"Fix",   tip:"you will hear it — overlapping voices, clipped or missing words, bleeds. Act on these." },
    { id:"check", glyph:"●", label:"Check", tip:"you might hear it — fillers, continuers, no-breath seams, slivers to listen to. Listen and decide. Low-confidence Fix rows land here too." },
    { id:"info",  glyph:"○", label:"Info",  tip:"probably fine, or not something you hear — sequence prep, planned slivers, long silences, and low-confidence Check rows." },
    { id:"all",   glyph:"",  label:"All",   tip:"every open finding in time order — one pass through the whole episode" },
  ];
  /** which rows PR.rows are: whose, and from which request */
  let shown: Shown={view:"",n:0}, asks=0;
  function loadLint(){
    const open=()=>projectId()+"|"+V.comp;
    const asked: Asked={view:open(),n:++asks};
    fetch(u("/lint?marks=1&comp="+encodeURIComponent(V.comp))).then(async r=>{
      const d=await r.json().catch(()=>null) as (Partial<LintResponse> & {error?: string}) | null;
      if(!r.ok||!d||!Array.isArray(d.issues)) throw new Error(d?.error||"HTTP "+r.status);
      return {...d,issues:d.issues};
    }).then(d=>{
      if(!lintReplies(asked,open(),shown)||(d.head&&d.head.projectId!==projectId())) return;
      shown={view:asked.view,n:asked.n};
      PR.rows=joinCuts(d.issues); PR.ignored=PR.rows.filter(i=>i.ignored).length; PR.questionSets=d.questions||[]; PR.notRun=d.notRun||[]; PR.lintError=null;
      if(PR.qSet&&!PR.questionSets.some(x=>x.set===PR.qSet)){ PR.qSet=""; PR.qOnly=false; }   // its set was cleared
      // Rows that do not know of an edit made here have what it cleared still in them: it stays hidden, and
      // an undo stays "re-checking". (No head: a server from before it said so.)
      if(!d.head||lintIsCurrent(SY.page,d.head.seq)){ PR.pendingCleared.clear(); PR.recheck=false; }
      buildChips(); renderProbs();
      bootMark("lint");
    }).catch(err=>{
      const what=lintFailed(asked,open(),shown);
      if(what==="drop") return;
      // No answer is not "no problems": the last rows stay, marked stale (paintLintError).
      PR.lintError=err instanceof Error?err.message:String(err);
      if(what==="clear"){ PR.rows=[]; PR.ignored=0; buildChips(); renderProbs(); }
      else paintLintError();
    });
  }
  /** A row was changed here and the server has it: a /lint answer from before that must not undo it. */
  function rowChanged(){
    const now=afterRowChange(asks,shown);
    if(now){ shown=now; loadLint(); }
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
  /** The badge that says some rules did not look: which and why on hover. */
  function paintNotRun(){
    A("#lintnotrun")?.remove();
    const n=PR.notRun.length;
    if(!n||PR.view==="history") return;
    const b=document.createElement("span"); b.id="lintnotrun"; b.className="tdtag"; b.textContent="⊘ "+n+" not run";
    b.title="these rules could not look, or not everywhere: no row of theirs does not mean clean\n\n"+PR.notRun.join("\n");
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
    const m=chipModel(PR.rows,PR,HES);
    const cct=(n: number)=>'<span class="cct">'+n+'</span>';
    // 1. View
    wrap.appendChild(seg("viewseg",[
      { on:PR.view==="todo", html:"To do"+cct(m.open), id:"todoView", tip:"findings still open", click:()=>{ if(PR.sort.key==="when"){ PR.sort.key="time"; PR.sort.dir=1; }   // open rows have no edit time
          PR.view="todo"; PR.typeSel=""; } },
      { on:PR.view==="done", html:"Done"+cct(m.done), id:"doneView", tip:"what you already handled — resolved by an edit (✓, with ↩ revert) or ignored (✗, with un-ignore)", click:()=>{ if(PR.view!=="done"){ PR.sort.key="when"; PR.sort.dir=-1; }   // what you did last comes first
          PR.view="done"; PR.typeSel=""; } },
      { on:PR.view==="history", html:"History", id:"historyChip", tip:"everything you did, in the order you did it — resolves, ignores, manual edits, reverts (newest first). What a command did is one line: click it for its edits. "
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
        if(target){ const armed=clearPress.isArmed(target); const title=sets.find(x=>x.set===target)?.title??target;
          const cc=document.createElement("span"); cc.id="qClearChip"; cc.className="chip"+(armed?" onchip":"");
          cc.textContent=armed?"✕ really clear “"+title+"”?":"✕ clear set";
          cc.title="done with these questions: archive the set and its answers (archive/ beside it — nothing is lost, the agent can still read them) and show the rows as they were";
          cc.onclick=()=>clearPress.press(target,()=>clearSet(target)); wrap.appendChild(cc); }
      }
    }
    if(PR.qOnly) return;   // the question view ignores tier and type — don't offer them
    // 2. Tier (To do only)
    if(PR.view==="todo"){
      wrap.appendChild(seg("tierseg",TIERS.map(t=>({ on:PR.tier===t.id, html:(t.glyph?t.glyph+" ":"")+t.label+(t.id==="all"?"":cct(m.tiers[t.id])), tip:t.tip,
        click:()=>{ PR.tier=t.id; PR.typeSel=""; } }))));
    }
    // 3. Types present in this view. Click = only this type; click again = all.
    PR.typeSel=m.typeSel;   // its last row went — back to all
    if(m.types.length>1||PR.typeSel){
      for(const {key,label,count} of m.types){
        const on=PR.typeSel===key;
        const ch=document.createElement("span");
        ch.className="chip"+(key==="redact"?" redactchip":key==="continuer"||key==="tau-crosstalk"?" continuerchip":"")+(on?" onchip":"")+(PR.typeSel&&!on?" off":"");
        ch.innerHTML=label+cct(count);
        ch.title=on?"showing only "+label+" — click for all types":"show only "+label;
        ch.onclick=()=>{ PR.typeSel=on?"":key; buildChips(); renderProbs(); };
        wrap.appendChild(ch);
      }
    }
    // Done only: order by timeline position or by when you acted.
    if(PR.view==="done"&&m.done>0){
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
    paintNotRun(); paintLintError();
    if(PR.view==="history"){
      // the pool fire button belongs to the problems table — without this it lingers
      // from the last problems render, offering "Remove all" against the history feed
      paintBatch(null);
      // Same reasoning for the fold's marker lane: it mirrors the FINDINGS list, and there
      // isn't one while History shows. Leaving the marks up would strand them against a
      // list you can no longer click back to.
      PR.markers.length=0; exec("fold.repaint");
      renderHistory(); return;
    }
    const rows=panelRows(PR.rows,PR,PR.pendingCleared,HES);
    const nRes=PR.rows.filter(i=>i.resolved).length;
    // PR.recheck: an undo/redo landed and these rows are still the PRE-undo lint, so the
    // "resolved" ones are precisely what may have just re-opened. Say that rather than
    // letting a stale ✓ read as fact for the ~1.4s the relint takes.
    const tt=A("#probtitle"); if(tt) tt.textContent=(PR.view==="done"?(nRes+" resolved · "+PR.ignored+" ignored · "):"")+(PR.recheck?"re-checking after undo…":"");
    paintBatch(EDIT?batchOffer(rows,PR.rows,PR,PR.pendingCleared,HES):null);
    const body=A("#probbody"); if(!body)return; body.innerHTML="";
    PR.markers.length=0;   // rebuilt below alongside PROBNAV — the fold lane draws this
    PROBNAV.length=0; PR.probIdx=-1; tombstoneTr=null;   // rebuilt below from the filtered+sorted jumpable rows (F8 walks this)
    for(const i of rows){
      const at=liveCompTime(i)??i.compTime??null;   // where a click goes, so the column agrees with it
      const m=rowModel(i,offerOf(i),{edit:EDIT,sped:onSpedClip(i,V.segs),recheck:PR.recheck,at,qSet:PR.qSet,words:HES});
      const tr=renderRow(m,{
        act:a=>act(i,a,tr),
        revert:()=>revert(tr,i,i.resolvedOp),
        ignore:on=>{ if(!i.mark) exec("edit.ignore",{i,on}); },
        // hear the mix with and without a mute before committing: writes nothing, so not gated on EDIT
        beforeDismiss:(td,row)=>exec("preview.addABButton",{td,tr:row,i}),   // called while the row is made: `tr` is not set yet
      });
      const msg=tr.lastElementChild as HTMLElement;
      for(const q of rowQs(i)) renderQ(msg,tr,q);
      if(i.compTime!=null){ const k=PROBNAV.length; PROBNAV.push({i,tr}); tr.onclick=()=>exec("problems.jump",k);
        // …and the same row as a mark in the fold's lane, which so shows exactly this list
        if(at!=null) PR.markers.push({t:at,nav:k,err:i.severity==="error"||rowTier(i)==="fix",rule:i.rule,label:typeLabel(i,HES)}); }
      // right-click: copy a locator, so a wrong row can be carved into a test fixture
      if(i.srcStart!=null&&i.srcEnd!=null){ tr.style.cursor="context-menu";
        tr.oncontextmenu=e=>{ e.preventDefault(); copyLocator(i); }; }
      body.appendChild(tr);
    }
    // The cursor follows its finding (no jump, the head stays where the user is working). One just
    // handled leaves a greyed row in its place until the user moves on.
    if(PR.curSel){
      const to=reanchor(PR.curSel,listed(),PR.rows,PR.pendingCleared);
      if("at" in to){ PR.probIdx=to.at; PR.curSel=PROBNAV[to.at].i; PROBNAV[to.at].tr.classList.add("current"); }
      else if("gone" in to){
        const m=tombstoneModel(PR.curSel,HES,{ignored:to.gone==="ignored",undo:EDIT&&SY.editAvail.undo});
        tombstoneTr=renderRow(m,{revert:()=>exec("edit.undo")},"↩ undo");
        body.insertBefore(tombstoneTr,PROBNAV[placeOf(PR.curSel,listed(),PR.sort,HES)]?.tr??null);
      }
    }
    document.querySelectorAll<HTMLElement>("#probtable th").forEach(th=>{ const key=th.dataset.sort; if(!key)return;
      const base=(th.textContent||"").replace(/[ ▲▼]+$/,"");
      th.textContent=base+(key===PR.sort.key?(PR.sort.dir>0?" ▲":" ▼"):""); });
    // PR.markers was just rebuilt — repaint the fold so its marker lane tracks the list.
    exec("fold.repaint");
  }

  /** One row as its model says (lib/fst/row-model.ts). */
  function renderRow(m: RowModel, on: { act?: (a: RowModel["buttons"][number]["action"]) => void; revert: () => void; ignore?: (on: boolean) => void; beforeDismiss?: (td: HTMLElement, tr: HTMLTableRowElement) => void }, revertLabel="↩ revert"): HTMLTableRowElement {
    const el=<K extends "td" | "span" | "button">(tag: K, cls: string, text="", title="")=>{ const x=document.createElement(tag); x.className=cls; x.textContent=text; if(title) x.title=title; return x; };
    const tr=document.createElement("tr"); tr.className=m.cls; if(m.title) tr.title=m.title;
    Object.assign(tr.dataset,m.data);
    const sev=el("td","c-sev"), time=el("td","c-time",m.time.text,m.time.title), type=el("td","c-type"), msg=el("td","c-msg");
    if(m.sev){ const g=el("span","sevg",m.sev.glyph,m.sev.title); g.style.color=m.sev.color; sev.appendChild(g); }
    for(const t of m.tags) type.appendChild(el("span",("tdtag "+t.cls).trim(),t.text,t.title));
    msg.appendChild(el("span",m.cls.startsWith("tombstone")?"tsmsg":"",m.message));
    for(const t of m.notes) msg.appendChild(el("span","tdtag "+t.cls,t.text,t.title));
    const button=(cls: string, label: string, title: string, press: () => void)=>{ const b=el("button",cls,label,title);
      b.onclick=ev=>{ ev.stopPropagation(); press(); }; msg.appendChild(b); return b; };
    const line=()=>msg.appendChild(document.createElement("br"));
    if(m.revert){ line(); const b=button("ignoreact",revertLabel,m.revert.title,on.revert);
      if(m.revert.why){ b.disabled=true; msg.appendChild(el("span","whynot",m.revert.why)); } }
    for(const a of m.buttons){ line(); button("redactact",a.label,a.title,()=>on.act?.(a.action)); }
    on.beforeDismiss?.(msg,tr);
    if(m.dismiss){ const d=m.dismiss; if(!msg.querySelector("button")) line(); button("ignoreact",d.label,d.title,()=>on.ignore?.(d.on)); }
    tr.append(sev,time,type,msg);
    return tr;
  }
  /** ↩ on a resolved row or a History entry. The view goes to the spot first, so the change is seen
   *  where it lands; nothing is armed, since the revert would move an armed range. */
  function revert(tr: HTMLTableRowElement, i: { entryId?: string; run?: string; compTime?: CompT | null }, op?: string){
    if(SY.frozen){ showHint("editing is frozen — nothing was sent",true); return; }
    queueRow(tr);
    if(i.compTime!=null) exec("fold.showRange",{t:i.compTime,arm:false});
    exec("edit.revert",{id:i.entryId,run:i.run,op,failed:renderProbs});
  }

  // ── History: the action log and the ignores, newest first ──
  // Fetched on every render (every edit changes it, and it is small). Not in PROBNAV: F8 walks problems.
  /** the runs opened to their rows, until the page is loaded again */
  const openRuns=new Set<string>();
  function renderHistory(){
    const comp=V.comp, stale=()=>PR.view!=="history"||V.comp!==comp;
    const say=(t: string)=>{ const tt=A("#probtitle"); if(tt) tt.textContent=t; };
    fetch(u("/history?comp="+encodeURIComponent(comp))).then(async r=>{
      const d=await r.json().catch(()=>null) as {entries?: HistoryRow[]; error?: string} | null;
      if(stale()) return;
      const body=A("#probbody"); if(!body) return; body.innerHTML="";
      PROBNAV.length=0; PR.probIdx=-1; tombstoneTr=null;
      if(!r.ok||!d){ say(historyFailed(r.status,d?.error||"HTTP "+r.status)); return; }
      const entries=d.entries??[];
      say(entries.length+" action"+(entries.length!==1?"s":"")+" · newest first");
      const showRow=(e: HistoryRow, inRun=false)=>{
        const tr=renderRow(historyRowModel(e,{edit:EDIT,recorded:fmtWhen(e.at)}),{
          revert:()=>revert(tr,{entryId:e.entryId,compTime:e.compTime},e.op),
          // the list behind this view still has it ignored: ask again once it isn't
          ...(e.kind==="ignore"?{ ignore:(on: boolean)=>{ queueRow(tr); exec("edit.ignore",{i:rowOfDismissal(e),on,done:loadLint}); } }:{}),
        });
        const t=e.compTime; if(t!=null) tr.onclick=()=>exec("fold.showRange",{t});
        if(inRun) tr.classList.add("inrun");
        body.appendChild(tr); };
      for(const l of historyLines(entries)){
        if(l.kind!=="run"){ showRow(l); continue; }
        const id=l.batch.id, open=openRuns.has(id);
        const tr=renderRow(historyRunModel(l,{edit:EDIT,open,recorded:[fmtWhen(l.at[0]),fmtWhen(l.at[1])]}),{ revert:()=>revert(tr,{run:id},l.batch.by) },"↩ revert all");
        tr.onclick=()=>{ if(open) openRuns.delete(id); else openRuns.add(id); renderHistory(); };
        body.appendChild(tr);
        if(open) for(const e of l.rows) showRow(e,true);
      }
    }).catch((err: unknown)=>{ if(!stale()) say(historyFailed(null,err instanceof Error?err.message:String(err))); });
  }
  // copy a one-line JSON fixture locator for a problem row → feeds scripts/snap-gen-fixtures.ts
  function copyLocator(i: LintRowLike){
    const ms=(t: number|null|undefined)=>t==null?null:Number(t.toFixed(3));
    const loc={project:projectId(), speaker:i.speaker||"", s0:ms(i.srcStart), s1:ms(i.srcEnd), text:i.text||""};
    const str=JSON.stringify(loc);
    const done=()=>{ const h=A("#hint"); if(h){ h.style.color="#7fd6a0"; h.textContent="copied locator · "+str; setTimeout(()=>{ h.textContent=""; h.style.color=""; },3000); } };
    if(navigator.clipboard&&navigator.clipboard.writeText) navigator.clipboard.writeText(str).then(done).catch(()=>window.prompt("fixture locator",str));
    else window.prompt("fixture locator",str);
  }
  // jump from the Problems table: zoom both timelines in + center on the problem. The
  // geometry+draw body (compToX/relayout/segAtBiasAfter/draw/drawSrc — all owned by widgets/fold.ts)
  // lives behind the fold.showRange command; this widget only fires it with the {t,tEnd} it holds.
  function jumpToProblem(t: CompT | null | undefined, tEnd: CompT | null | undefined, finding?: LintRowLike){
    // Positions come from the LIVE timeline, not the row's stored compTime — see liveCompTime.
    if(finding){ const lt=liveCompTime(finding); if(lt!=null){ const le=liveCompTime(finding,true); t=lt; tEnd=le??tEnd; } }
    if(t==null) return;   // PROBNAV entries always carry a compTime (only jumpable rows are pushed) — narrow for the typed ShowRangeArg; behaviour-neutral
    exec("fold.showRange",{t,tEnd:tEnd==null?undefined:tEnd,finding});   // the row rides along as the armed range's provenance (registry.AudSource "lint")
  }

  /** What the row lets you do; its buttons and the f / m / x keys all read this. No edit while one
   *  is on its way: the row stays armed until the relint, and a second press must not send it twice. */
  function offerOf(i: LintRowLike): RowOffer { return rowOffer(i,EDIT&&!onSpedClip(i,V.segs)&&!PR.pendingCleared.has(probKey(i)),PANEL); }
  /** Do one of the row's actions. The row goes to queued and leaves the list until the relint only
   *  once there is a write to send; it comes back if that edit did not happen. */
  function act(i: LintRowLike, a: RowActionSpec & { of?: LintRowLike }, tr?: HTMLTableRowElement | null){
    if(SY.frozen){ showHint("editing is frozen — nothing was sent",true); return; }
    const cmd=rowCommand(a.of??i,a,V.segs,V.comp,PANEL);
    if("refused" in cmd){ showHint(cmd.why,!cmd.done); return; }
    const keys=[i,...clearedWith(a.of??i,a,PR.rows)].map(probKey);
    const row=tr??trOf(i); if(row) queueRow(row);
    for(const k of keys) PR.pendingCleared.add(k);
    exec("edit.row",{cmd,failed:()=>{ for(const k of keys) PR.pendingCleared.delete(k); buildChips(); renderProbs(); }});
  }

  // ── the batch button: what the list offers as one commit (lib/fst/row-list.ts batchOffer) ──
  const batchPress=twoPress(()=>renderProbs());
  function paintBatch(o: BatchOffer | null){
    batchPress.keep(o?o.key:null);
    const b=A("#removeAllBtn"); if(!b) return;
    b.style.display=o?"":"none"; if(!o) return;
    const armed=batchPress.isArmed(o.key), w=o.write;
    b.disabled=!w; b.textContent=armed?o.confirm:o.label; b.title=o.title; b.classList.toggle("armed",armed);
    b.onclick=w?()=>batchPress.press(o.key,()=>fireBatch(w)):null;
  }
  function fireBatch(w: BatchWrite){
    if(SY.frozen){ showHint("editing is frozen — nothing was sent",true); return; }
    switch(w.kind){
      case "resolve-slivers": exec("edit.resolveSlivers"); return;
      case "trim-silence": exec("edit.trimSilence"); return;
      case "remove-slivers": exec("edit.removeSliverAll",{tauIds:w.tauIds}); return;
      case "remove-pool": exec("edit.removePool",{pool:w.pool,n:w.n,conf:w.conf}); return;
    }
  }

  /** The armed finding as the list has it NOW (null = nothing armed, or it has gone). The band keeps
   *  the row it was armed with, and an edit since then may have resolved or moved it. */
  function armedRow(): LintRowLike | null { return PB.audFinding&&rowNow(PR.rows,PB.audFinding); }
  function trOf(i: LintRowLike): HTMLTableRowElement | null {
    const k=probKey(i); const hit=PROBNAV.find(e=>probKey(e.i)===k); return hit?hit.tr:null;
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
      // f / m / x on the ARMED finding (playback.audFinding, never the panel cursor).
      { id:"problems.actArmed", run(){ const i=armedRow(), a=i&&offerOf(i).main; if(!a) return;
          if(a.kind==="dismiss") exec("problems.dismissArmed"); else act(i,a); } },
      { id:"problems.silenceArmed", run(){ const i=armedRow(), a=i&&offerOf(i).actions.find(a=>a.kind==="silence-filler"); if(a) act(i,a); } },
      // ignoring moves on to the next finding (the next Space listens); un-ignoring stays put
      { id:"problems.dismissArmed", run(){ const i=armedRow(), d=i&&offerOf(i).dismiss; if(!d||i.mark) return;
          exec("edit.ignore",{i,on:d==="ignore"}); if(d==="ignore") exec("problems.next"); } },
    ],
  };
  /** The row the digit keys answer: the armed finding, else the panel cursor. */
  function questionRow(): LintRowLike | null { const i=armedRow(); if(i&&rowQs(i).length) return i;
    const c=PROBNAV[PR.probIdx]?.i; return c&&rowQs(c).length?c:null; }
  return { widget, loadLint, rowChanged, renderProbs, buildChips, armedOffer: ()=>{ const i=armedRow(); return i&&offerOf(i); }, hasQuestion: ()=>questionRow()!==null };
}
