/**
 * marks.ts — review QUESTIONS: things someone (usually an agent) wants the owner to decide in
 * FST, and the owner's answers. (Born as "review marks"; the file and folder keep that name.)
 *
 * A question SET is one JSON file, `.fst-marks/<projectId>/<set>.json`, written by whoever wants
 * the answers (`descript questions add`, or by hand). One format:
 *
 *   {
 *     "title": "Cut sounds — first 15",      // shown on the panel's question chip
 *     "ask":   "what to do with each cut",   // the hover on that chip
 *     "multi": true,                         // default for items: checkboxes (false = radio)
 *     "verdicts": ["good","bad"],            // default choices for items without their own
 *     "marks": [ item, … ]
 *   }
 *
 * An item is anchored one of two ways (or both):
 *   - `finding`: a lint finding's durable identity (finding-id.ts — rule + speaker + span on the
 *     rule's clock, optional run/raw), matched like an ignore (`sameFinding`), so the question
 *     rides ON that finding's Problems row — its play/audition/actions included — and follows
 *     it through relints and edits. `tauId`/`cutEdge` are recorded for people, not matching.
 *   - `track` + `start` (+ `end`): a point/range on a track's RAW clock (the label clock, which
 *     no edit moves). The item gets a row of its own (rule `mark-<set>`), and is drawn on the
 *     label lanes as kind `mark:<set>`. A finding item that also carries a track point falls
 *     back to its own row when the finding no longer exists.
 * Item fields: `id`, `text` (one line), `note?` (hover), `group?`, `choices?` (else the set's
 * `verdicts`, else good/bad/unsure), `multi?` (else the set's, else true).
 *
 * Answers go to `<set>.feedback.json` beside the set: `{ <id>: { choices: string[], note?, at } }`
 * (an older file's single `verdict` reads as `choices: [verdict]`). Local review state only —
 * nothing here touches the Descript project, so none of it is gated by --allow-write. A set
 * that is done is CLEARED (`archiveSet`): set + answers move to `archive/` beside it, and the
 * rows look exactly as before it was asked. The `/marks` page still renders point items but
 * nothing needs it: the Problems panel is where questions are answered. Docs: docs/questions.md.
 */

import { plus, type TrackT } from "../clock-types.js";
import fs from "node:fs";
import path from "node:path";
import { fstStateDir, readStateFile, updateStateFile, withStateLock } from "./state-dir.js";
import { formatTimeTenths } from "../utils.js";
import type { TileLabel } from "../labels.js";
import type { TrackName } from "../id-types.js";
import { Place } from "../place.js";

/** A lint finding's identity, as an item anchors to it (finding-id.ts FindingProbe; the rule is
 *  kept a plain string so a set file never fails to load over a renamed rule). */
export interface MarkFinding {
  rule: string;
  speaker?: string;
  s0: number;
  s1: number;
  run?: [number, number];
  raw?: Place;
  /** for people reading the file — not part of the match */
  tauId?: string;
  cutEdge?: string;
}

export interface Mark {
  id: string;
  /** the lint finding this question is about (see the header) */
  finding?: MarkFinding;
  /** label-track name (`host`, `guest`) — the sceneClocks / TrackEnergy name. Required unless
   *  `finding` is given. */
  track?: TrackName;
  /** track time on that track; `end` omitted or equal to `start` = a point */
  start?: TrackT;
  end?: TrackT;
  /** short text drawn on the lane and shown in the list */
  text: string;
  /** longer explanation, list only */
  note?: string;
  /** free grouping key for the list (e.g. "other speaker talking") */
  group?: string;
  /** this mark's own answer buttons, in place of the set's `verdicts` (a mark whose options
   *  differ from its neighbours': "keep “Yeah”", "drop “and,”", "accept") */
  choices?: string[];
  /** checkboxes (true, the default) or one answer (false) */
  multi?: boolean;
}

/** An item with a place of its own on a track. */
export type PointMark = Mark & { track: TrackName; start: TrackT };
export const isPointMark = (m: Mark): m is PointMark => typeof m.track === "string" && typeof m.start === "number";

export interface MarkSet {
  set: string;
  title: string;
  /** what the reviewer is being asked, shown at the top of the page */
  ask?: string;
  /** verdict button labels; keys 1..n on the page */
  verdicts?: string[];
  /** default for items: checkboxes (true / absent) or radio (false) */
  multi?: boolean;
  marks: Mark[];
}

export interface MarkFeedback {
  choices?: string[];
  /** the single answer of a file written before `choices` — read through `answerOf` */
  verdict?: string;
  note?: string;
  at: string;
}

/** The chosen answers of one feedback entry, old (`verdict`) or new (`choices`). */
export const answerOf = (fb: MarkFeedback | undefined): string[] => fb?.choices ?? (fb?.verdict ? [fb.verdict] : []);

/** One question as the Problems panel shows it (on a finding's row, or as a point row). */
export interface RowQuestion {
  set: string;
  id: string;
  /** the set's title and ask — the hover */
  title: string;
  ask?: string;
  text: string;
  note?: string;
  choices: string[];
  multi: boolean;
  /** chosen answers so far ([] = unanswered unless there is a note) */
  answer: string[];
  answerNote?: string;
}

export function rowQuestion(ms: MarkSet, m: Mark, fb: MarkFeedback | undefined): RowQuestion {
  return {
    set: ms.set,
    id: m.id,
    title: ms.title,
    ask: ms.ask,
    text: m.text,
    note: m.note,
    choices: m.choices?.length ? m.choices : ms.verdicts?.length ? ms.verdicts : DEFAULT_VERDICTS,
    multi: m.multi ?? ms.multi ?? true,
    answer: answerOf(fb),
    answerNote: fb?.note,
  };
}

/** Answered = at least one choice, or a note. */
export const isAnswered = (fb: MarkFeedback | undefined): boolean => answerOf(fb).length > 0 || !!fb?.note;

export const DEFAULT_VERDICTS = ["good", "bad", "unsure"];
const SET_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export const marksDir = (projectId: string): string => path.join(fstStateDir("marks"), projectId);
export const markKind = (set: string): string => `mark:${set}`;

export function listMarkSets(projectId: string): MarkSet[] {
  const dir = marksDir(projectId);
  if (!fs.existsSync(dir)) return [];
  const out: MarkSet[] = [];
  for (const f of fs.readdirSync(dir).sort()) {
    if (!f.endsWith(".json") || f.endsWith(".feedback.json")) continue;
    const s = readMarkSet(projectId, f.slice(0, -".json".length));
    if (s) out.push(s);
  }
  return out;
}

export function readMarkSet(projectId: string, set: string): MarkSet | null {
  if (!SET_RE.test(set)) return null;
  const p = path.join(marksDir(projectId), `${set}.json`);
  if (!fs.existsSync(p)) return null;
  const j = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<MarkSet>;
  if (!Array.isArray(j.marks)) throw new Error(`marks: ${p} has no "marks" array`);
  for (const m of j.marks) {
    if (typeof m?.id !== "string" || typeof m.text !== "string") throw new Error(`marks: ${p}: every item needs an "id" and a "text"`);
    const f = m.finding;
    const findingOk = !!f && typeof f.rule === "string" && typeof f.s0 === "number" && typeof f.s1 === "number";
    if (!findingOk && !isPointMark(m)) throw new Error(`marks: ${p}: item "${m.id}" needs a "finding" {rule, s0, s1} or a "track" + "start"`);
  }
  return { set, title: j.title ?? set, ask: j.ask, verdicts: j.verdicts, multi: j.multi, marks: j.marks };
}

const setPath = (projectId: string, set: string) => path.join(marksDir(projectId), `${set}.json`);

/** Write a whole set (creating the folder). The name must be a plain file stem. */
export function writeMarkSet(projectId: string, ms: MarkSet): string {
  if (!SET_RE.test(ms.set)) throw new Error(`marks: bad set name "${ms.set}" (letters, digits, . _ -)`);
  const ids = new Set<string>();
  for (const m of ms.marks) {
    if (ids.has(m.id)) throw new Error(`marks: duplicate item id "${m.id}"`);
    ids.add(m.id);
  }
  const p = setPath(projectId, ms.set);
  updateStateFile(p, { read: () => ms, text: (now) => JSON.stringify({ ...now, set: undefined }, null, 2) + "\n" }, () => ms); // the name is the file's
  return p;
}

/** Clear a set: move it and its answers into `archive/` beside it, stamped, so nothing is lost
 *  and the panel shows the rows as they were before the set was asked. Returns the new paths. */
export function archiveSet(projectId: string, set: string, now = new Date()): string[] {
  if (!SET_RE.test(set) || !fs.existsSync(setPath(projectId, set))) throw new Error(`marks: no set "${set}"`);
  const dir = path.join(marksDir(projectId), "archive");
  fs.mkdirSync(dir, { recursive: true });
  const ts = now.toISOString().replace(/[:.]/g, "-");
  return withStateLock(feedbackPath(projectId, set), () => {
    const out: string[] = [];
    for (const [from, to] of [
      [setPath(projectId, set), `${set}.${ts}.json`],
      [feedbackPath(projectId, set), `${set}.${ts}.feedback.json`],
    ]) {
      if (!fs.existsSync(from)) continue;
      const dest = path.join(dir, to);
      fs.renameSync(from, dest);
      out.push(dest);
    }
    return out;
  });
}

const feedbackPath = (projectId: string, set: string) => path.join(marksDir(projectId), `${set}.feedback.json`);

export function readFeedback(projectId: string, set: string): Record<string, MarkFeedback> {
  if (!SET_RE.test(set)) return {};
  const answers = (json: unknown) => (json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, MarkFeedback>) : undefined);
  return readStateFile(feedbackPath(projectId, set), answers, `the answers to "${set}" given before now show as not given.`) ?? {};
}

/** Record (or with no choice and no note, clear) the reviewer's answer for one item. `choices`
 *  is the whole answer (the client sends the full set after a toggle); a lone `verdict` (the
 *  /marks page) is the one-choice answer. Choices the item does not offer are refused, and a
 *  one-answer item takes at most one. */
export function setFeedback(
  projectId: string,
  set: string,
  id: string,
  fb: { choices?: string[]; verdict?: string; note?: string },
): Record<string, MarkFeedback> {
  const ms = readMarkSet(projectId, set);
  if (!ms) throw new Error(`marks: no set "${set}"`);
  const m = ms.marks.find((x) => x.id === id);
  if (!m) throw new Error(`marks: set "${set}" has no mark "${id}"`);
  const q = rowQuestion(ms, m, undefined);
  const picked = [...new Set(fb.choices ?? (fb.verdict ? [fb.verdict] : []))];
  const bad = picked.filter((c) => !q.choices.includes(c));
  if (bad.length) throw new Error(`marks: "${id}" does not offer ${bad.map((c) => `"${c}"`).join(", ")}`);
  if (!q.multi && picked.length > 1) throw new Error(`marks: "${id}" takes one answer`);
  picked.sort((a, b) => q.choices.indexOf(a) - q.choices.indexOf(b));
  const how = { read: () => readFeedback(projectId, set), text: (all: Record<string, MarkFeedback>) => JSON.stringify(all, null, 2) + "\n" };
  return updateStateFile(feedbackPath(projectId, set), how, ({ [id]: _was, ...others }) => {
    if (!fs.existsSync(setPath(projectId, set))) throw new Error(`marks: set "${set}" has been cleared`); // by another process since, its answers with it
    return !picked.length && !fb.note ? others : { ...others, [id]: { choices: picked, note: fb.note || undefined, at: new Date().toISOString() } };
  }).now;
}

/** A track's marks as raw-clock labels of kind `mark:<set>`, for the label lanes. A point
 *  gets a small visible width. Kept apart from the real labels: callers append these for
 *  DISPLAY only — lint and the edit ops must never see them. */
export function markLabels(projectId: string, track: TrackName): TileLabel[] {
  const out: TileLabel[] = [];
  for (const s of listMarkSets(projectId)) {
    for (const m of s.marks) {
      if (!isPointMark(m) || m.track !== track) continue;
      const end = m.end != null && m.end > m.start ? m.end : plus(m.start, 0.02);
      // a mark is placed on one speaker's recording: track time
      out.push({ kind: markKind(s.set), w: m.text, start: m.start, end });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

export interface MarkRow extends PointMark {
  /** comp seconds to jump to; null when nothing near it plays in this comp */
  compT: number | null;
  /** true when the mark itself is inside kept material (else compT is the nearest kept spot) */
  inComp: boolean;
  /** lane index of the track for /audition?track=, or -1 */
  lane: number;
  feedback?: MarkFeedback;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ESCAPES[c]);

/** The review page. Plain HTML + a little inline JS; it talks to the same server
 *  (`marks/feedback`, `audition`) and retargets the viewer tab through its `#…&t=` deep link. */
export function renderMarksHtml(o: {
  projectId: string;
  projectName: string;
  comp: string;
  sets: MarkSet[];
  set: MarkSet | null;
  rows: MarkRow[];
}): string {
  const verdicts = o.set?.verdicts?.length ? o.set.verdicts : DEFAULT_VERDICTS;
  const setLinks = o.sets
    .map((s) => `<a class="set${s.set === o.set?.set ? " on" : ""}" href="marks?set=${encodeURIComponent(s.set)}">${esc(s.title)} <small>${s.marks.length}</small></a>`)
    .join("");
  let group: string | undefined;
  const body = o.rows
    .map((r, i) => {
      const head = r.group !== group ? `<tr class="grp"><td colspan="6">${esc((group = r.group) ?? "")}</td></tr>` : "";
      const dur = r.end != null && r.end > r.start ? `${Math.round((r.end - r.start) * 1000)} ms` : "point";
      const jump =
        r.compT == null
          ? `<span class="dim">not in ${esc(o.comp)}</span>`
          : `<a class="jump" target="fstmain" href="./#project=${encodeURIComponent(o.projectId)}&comp=${encodeURIComponent(o.comp)}&t=${r.compT.toFixed(3)}">${formatTimeTenths(r.compT)}</a>${r.inComp ? "" : ` <span class="dim" title="the mark is in cut material; this is the nearest kept spot">≈ cut</span>`}`;
      const fb = r.feedback;
      const chosen = answerOf(fb);
      const btns = (r.choices?.length ? r.choices : verdicts)
        .map((v, k) => `<button class="v${chosen.includes(v) ? " on" : ""}" data-v="${esc(v)}" title="key ${k + 1}">${k + 1} ${esc(v)}</button>`)
        .join("");
      return `${head}<tr class="row" data-i="${i}" data-id="${esc(r.id)}" data-lane="${r.lane}" data-s="${r.start}" data-e="${r.end ?? r.start}">
<td class="n">${i + 1}</td>
<td><b>${esc(r.track)}</b> ${formatTimeTenths(r.start)} <span class="dim">${dur}</span></td>
<td>${esc(r.text)}${r.note ? `<div class="dim">${esc(r.note)}</div>` : ""}</td>
<td><button class="play" title="play this track, 1 s either side (space)">▶ track</button> ${jump}</td>
<td class="vs">${btns}</td>
<td><input class="note" placeholder="note" value="${esc(fb?.note ?? "")}"></td></tr>`;
    })
    .join("\n");
  return `<!doctype html><meta charset="utf-8"><title>marks — ${esc(o.projectName)}</title>
<style>
body{font:13px/1.45 -apple-system,system-ui,sans-serif;background:#16181d;color:#d6dae0;margin:0;padding:14px 18px}
h1{font-size:15px;margin:0 0 4px} .ask{color:#aab2bf;margin:0 0 10px;max-width:70em} .dim{color:#7b8494} small{color:#7b8494}
a{color:#4ea3e0;text-decoration:none} a:hover{text-decoration:underline}
.sets{margin:0 0 10px;display:flex;gap:8px;flex-wrap:wrap} .set{padding:2px 8px;border:1px solid #333a45;border-radius:10px} .set.on{background:#263042;border-color:#4ea3e0}
table{border-collapse:collapse;width:100%} td{padding:4px 8px;border-top:1px solid #262b33;vertical-align:top}
tr.grp td{padding-top:14px;border:0;color:#e0a44e;font-weight:600} tr.row.cur{background:#1f2633;outline:1px solid #4ea3e0}
tr.row.done .n::after{content:" ✓";color:#4ea3e0} .n{color:#7b8494;white-space:nowrap}
button{font:inherit;background:#232831;color:#d6dae0;border:1px solid #39414d;border-radius:4px;padding:1px 7px;cursor:pointer}
button.v.on{background:#1d4f7a;border-color:#4ea3e0;color:#fff;font-weight:600} .vs{white-space:nowrap}
input.note{font:inherit;background:#101216;color:#d6dae0;border:1px solid #39414d;border-radius:4px;padding:1px 6px;width:16em}
.keys{color:#7b8494;margin:0 0 8px} #tally{float:right;color:#aab2bf}
</style>
<span id="tally"></span>
<h1>${esc(o.set?.title ?? "Review marks")} <small>${esc(o.projectName)} · ${esc(o.comp)}</small></h1>
${o.set?.ask ? `<p class="ask">${esc(o.set.ask)}</p>` : ""}
<div class="sets">${setLinks || '<span class="dim">no mark sets for this project</span>'}</div>
<p class="keys">j / k move · space play · enter jump in the viewer · ${verdicts.map((v, k) => `${k + 1} ${esc(v)}`).join(" · ")} · 0 clear · n note</p>
<table>${body}</table>
<script>
const SET=${JSON.stringify(o.set?.set ?? "")}, rows=[...document.querySelectorAll("tr.row")]; let cur=-1, au=null;
function tally(){ const d=rows.filter(r=>r.querySelector(".v.on")).length; document.getElementById("tally").textContent=d+" / "+rows.length+" answered";
  rows.forEach(r=>r.classList.toggle("done",!!r.querySelector(".v.on"))); }
function sel(i){ if(i<0||i>=rows.length) return; if(cur>=0) rows[cur].classList.remove("cur"); cur=i; rows[i].classList.add("cur"); rows[i].scrollIntoView({block:"nearest"}); }
function play(r){ if(au){ au.pause(); } const s=+r.dataset.s, e=+r.dataset.e, lane=+r.dataset.lane; if(lane<0) return;
  au=new Audio("audition?raw=1&track="+lane+"&s0="+Math.max(0,s-1).toFixed(3)+"&s1="+(e+1).toFixed(3)); au.play(); }
function jump(r){ const a=r.querySelector("a.jump"); if(a) window.open(a.href,"fstmain"); }
function save(r,verdict){ const note=r.querySelector(".note").value;
  fetch("marks/feedback",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({set:SET,id:r.dataset.id,verdict,note})})
    .then(x=>x.json()).then(j=>{ if(!j.ok){ document.getElementById("tally").textContent="save failed: "+(j.error||"?"); return; }
      r.querySelectorAll(".v").forEach(b=>b.classList.toggle("on",b.dataset.v===verdict)); tally(); }); }
const cv=r=>{ const b=r.querySelector(".v.on"); return b?b.dataset.v:""; };
rows.forEach((r,i)=>{ r.addEventListener("click",()=>sel(i));
  r.querySelector(".play").addEventListener("click",()=>play(r));
  r.querySelectorAll(".v").forEach(b=>b.addEventListener("click",()=>save(r,b.classList.contains("on")?"":b.dataset.v)));
  r.querySelector(".note").addEventListener("change",()=>save(r,cv(r))); });
document.addEventListener("keydown",e=>{ if(e.target.tagName==="INPUT"){ if(e.key==="Escape"||e.key==="Enter") e.target.blur(); return; }
  if(e.metaKey||e.ctrlKey||e.altKey) return; const r=rows[cur];
  if(e.key==="j"){ sel(Math.min(rows.length-1,cur+1)); } else if(e.key==="k"){ sel(Math.max(0,cur-1)); }
  else if(!r) return; else if(e.key===" "){ e.preventDefault(); play(r); } else if(e.key==="Enter"){ jump(r); }
  else if(e.key==="n"){ e.preventDefault(); r.querySelector(".note").focus(); }
  else if(e.key==="0"){ save(r,""); }
  else { const b=r.querySelectorAll(".v")[+e.key-1]; if(b){ save(r,b.dataset.v); play(rows[Math.min(rows.length-1,cur+1)]); sel(Math.min(rows.length-1,cur+1)); } } });
tally(); if(rows.length) sel(0);
</script>`;
}
