/**
 * marks.ts — review marks: arbitrary points and ranges someone (usually an agent) wants a
 * human to look at in FST, plus the human's verdict on each.
 *
 * A mark SET is one JSON file, `.fst-marks/<projectId>/<set>.json`, written by whoever wants
 * the review. Marks live on a track's RAW source clock (the label clock), so they survive
 * comp edits and spreads the same way labels do. FST shows them two ways:
 *   - on the label lanes, as an extra open-vocab label kind `mark:<set>` (the lanes already
 *     draw any kind the labels carry — see /vocab), so a mark is visible in place;
 *   - on the review page `/marks?set=<set>`: one row per mark with a jump link into the
 *     viewer, a play button, verdict buttons and a note.
 * Verdicts go to `<set>.feedback.json` beside the set. Local review state only: nothing here
 * touches the Descript project, so none of it is gated by --allow-write.
 */

import { asTrack, type TrackT } from "../clock-types.js";
import fs from "node:fs";
import path from "node:path";
import { fstStateDir } from "./state-dir.js";
import type { TileLabel } from "../labels.js";
import type { TrackName } from "../id-types.js";

export interface Mark {
  id: string;
  /** label-track name (`host`, `guest`) — the sceneClocks / TrackEnergy name */
  track: TrackName;
  /** track time on that track; `end` omitted or equal to `start` = a point */
  start: TrackT;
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
}

export interface MarkSet {
  set: string;
  title: string;
  /** what the reviewer is being asked, shown at the top of the page */
  ask?: string;
  /** verdict button labels; keys 1..n on the page */
  verdicts?: string[];
  marks: Mark[];
}

export interface MarkFeedback {
  verdict?: string;
  note?: string;
  at: string;
}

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
  return { set, title: j.title ?? set, ask: j.ask, verdicts: j.verdicts, marks: j.marks };
}

const feedbackPath = (projectId: string, set: string) => path.join(marksDir(projectId), `${set}.feedback.json`);

export function readFeedback(projectId: string, set: string): Record<string, MarkFeedback> {
  if (!SET_RE.test(set)) return {};
  const p = feedbackPath(projectId, set);
  return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, MarkFeedback>) : {};
}

/** Record (or with neither verdict nor note, clear) the reviewer's answer for one mark. */
export function setFeedback(
  projectId: string,
  set: string,
  id: string,
  fb: { verdict?: string; note?: string },
): Record<string, MarkFeedback> {
  const ms = readMarkSet(projectId, set);
  if (!ms) throw new Error(`marks: no set "${set}"`);
  if (!ms.marks.some((m) => m.id === id)) throw new Error(`marks: set "${set}" has no mark "${id}"`);
  const all = readFeedback(projectId, set);
  if (!fb.verdict && !fb.note) delete all[id];
  else all[id] = { verdict: fb.verdict || undefined, note: fb.note || undefined, at: new Date().toISOString() };
  fs.writeFileSync(feedbackPath(projectId, set), JSON.stringify(all, null, 2) + "\n");
  return all;
}

/** A track's marks as raw-clock labels of kind `mark:<set>`, for the label lanes. A point
 *  gets a small visible width. Kept apart from the real labels: callers append these for
 *  DISPLAY only — lint and the edit ops must never see them. */
export function markLabels(projectId: string, track: TrackName): TileLabel[] {
  const out: TileLabel[] = [];
  for (const s of listMarkSets(projectId)) {
    for (const m of s.marks) {
      if (m.track !== track) continue;
      const end = m.end != null && m.end > m.start ? m.end : m.start + 0.02;
      // a mark is placed on one speaker's recording: track time
      out.push({ kind: markKind(s.set), w: m.text, start: m.start, end: asTrack(end) });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

export interface MarkRow extends Mark {
  /** comp seconds to jump to; null when nothing near it plays in this comp */
  compT: number | null;
  /** true when the mark itself is inside kept material (else compT is the nearest kept spot) */
  inComp: boolean;
  /** lane index of the track for /audition?track=, or -1 */
  lane: number;
  feedback?: MarkFeedback;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const clock = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;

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
          : `<a class="jump" target="fstmain" href="./#project=${encodeURIComponent(o.projectId)}&comp=${encodeURIComponent(o.comp)}&t=${r.compT.toFixed(3)}">${clock(r.compT)}</a>${r.inComp ? "" : ` <span class="dim" title="the mark is in cut material; this is the nearest kept spot">≈ cut</span>`}`;
      const fb = r.feedback;
      const btns = (r.choices?.length ? r.choices : verdicts)
        .map((v, k) => `<button class="v${fb?.verdict === v ? " on" : ""}" data-v="${esc(v)}" title="key ${k + 1}">${k + 1} ${esc(v)}</button>`)
        .join("");
      return `${head}<tr class="row" data-i="${i}" data-id="${esc(r.id)}" data-lane="${r.lane}" data-s="${r.start}" data-e="${r.end ?? r.start}">
<td class="n">${i + 1}</td>
<td><b>${esc(r.track)}</b> ${clock(r.start)} <span class="dim">${dur}</span></td>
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
