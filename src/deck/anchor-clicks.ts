// One-time migration: turn a recorded click list into slide/click cues on the script's words.
//
//   npx tsx src/deck/anchor-clicks.ts <example> <clicks.json> [--write]
//
// clicks.json: [{ atMs, slide, click }, ...] on the composition timeline (a deck walk recorded or
// aligned outside Studio). Each click is anchored to the first word starting at or after it; it
// fires DECK_PAD_MS ahead of that word by default, and gets an explicit pad= where the recorded time
// differs from that by more than PAD_TOLERANCE_MS (a click in a pause), so the port changes nothing.
// A word already inside a bold range reuses that range's anchor with a pad.
//
// Without --write, prints the plan; with it, rewrites <example>/script.md (renumbering the existing
// cues in every paragraph it touches).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { extractSpokenWords, loadCompositionTranscript, syncResult } from "../compiler/sync";
import { DECK_PAD_MS } from "../verb-registry";
import { scriptFor } from "../project";
import { isHeaderLine } from "../compiler/header-line";

const PAD_TOLERANCE_MS = 100;

interface Click {
  atMs: number;
  slide: number;
  click: number;
}
interface Word {
  line: number; // index into script lines
  start: number; // char offset of the raw token in the line
  end: number;
  para: number;
  timeMs?: number;
}
interface Cue {
  word: number; // global script word index
  action: string; // "click", "click 2", "slide 7", "slide 7:2"
  atMs: number; // recorded time
}

const args = process.argv.slice(2);
const [example, clicksPath] = args;
if (!example || !clicksPath) {
  console.error("usage: tsx src/deck/anchor-clicks.ts <example> <clicks.json> [--write]");
  process.exit(2);
}
const projectDir = path.resolve("examples", example);
const scriptPath = scriptFor(projectDir);
const script = readFileSync(scriptPath, "utf-8");
const lines = script.split("\n");
const recorded = JSON.parse(readFileSync(clicksPath, "utf-8")) as Click[];

// Script words with their positions, in the same order extractSpokenWords yields them
const words: Word[] = [];
let para = -1;
let prevPhrase = false;
for (const [li, raw] of lines.entries()) {
  const t = raw.trim();
  const isPhrase = t !== "" && !isHeaderLine(t) && !t.startsWith(">") && !t.startsWith("//");
  if (isPhrase && !prevPhrase) para++;
  prevPhrase = isPhrase;
  if (!isPhrase) continue;
  for (const m of raw.matchAll(/\S+/g)) {
    if (m[0].replace(/\*\*/g, "").replace(/`/g, "") === "") continue;
    words.push({ line: li, start: m.index, end: m.index + m[0].length, para });
  }
}
const spoken = extractSpokenWords(script);
if (spoken.length !== words.length) throw new Error(`word count mismatch: ${words.length} vs ${spoken.length}`);

// Times from the transcript alignment
const captions = loadCompositionTranscript(projectDir);
const { ops } = syncResult(spoken, captions);
for (const op of ops) if (op.type === "match") words[op.scriptIdx].timeMs = captions[op.transcriptIdx].startMs;

// Recorded clicks → cues relative to the running deck state, each on the next word
const cues: Cue[] = [];
let state = { slide: 1, click: 0 };
let from = 0;
for (const c of recorded) {
  let action: string;
  if (c.slide !== state.slide || c.click < state.click)
    action = c.click ? `slide ${String(c.slide)}:${String(c.click)}` : `slide ${String(c.slide)}`;
  else if (c.click > state.click)
    action = c.click - state.click === 1 ? "click" : `click ${String(c.click - state.click)}`;
  else continue;
  state = { slide: c.slide, click: c.click };
  let w = from;
  while (w < words.length && (words[w].timeMs === undefined || words[w].timeMs! < c.atMs)) w++;
  if (w >= words.length) w = words.length - 1;
  from = w;
  cues.push({ word: w, action, atMs: c.atMs });
}

// Cues on one word within PAD_TOLERANCE_MS of each other collapse into the state they end in, as
// one cue relative to the state before; further apart they stay separate cues with their own pads.
const groups: Cue[][] = [];
for (const q of cues) {
  const g = groups.at(-1);
  if (g?.[0].word === q.word && q.atMs - g[0].atMs <= PAD_TOLERANCE_MS) g.push(q);
  else groups.push([q]);
}
const merged: Cue[] = [];
let st = { slide: 1, click: 0 };
for (const group of groups) {
  const q = group[0];
  const end = { ...st };
  for (const g of group) {
    const m = /^(slide|click)(?: (\d+)(?::(\d+))?)?$/.exec(g.action)!;
    if (m[1] === "slide") Object.assign(end, { slide: Number(m[2]), click: Number(m[3] ?? 0) });
    else end.click += Number(m[2] ?? 1);
  }
  let action: string;
  if (end.slide !== st.slide || end.click < st.click)
    action = end.click ? `slide ${String(end.slide)}:${String(end.click)}` : `slide ${String(end.slide)}`;
  else action = end.click - st.click === 1 ? "click" : `click ${String(end.click - st.click)}`;
  st = end;
  merged.push({ word: q.word, action, atMs: group[group.length - 1].atMs });
}

// Bold spans already in each paragraph (in word indices), from the raw tokens
interface Span {
  first: number;
  last: number;
  cues: string[];
  old?: number; // original anchor number within the paragraph
}
const spans = new Map<number, Span[]>();
{
  let open: number | null = null;
  for (const [i, w] of words.entries()) {
    const tok = lines[w.line].slice(w.start, w.end);
    const list = spans.get(w.para) ?? [];
    spans.set(w.para, list);
    if (tok.startsWith("**") && open === null) open = i;
    if (open !== null && tok.replace(/[.,!?;:)"']+$/, "").endsWith("**") && (tok.length > 2 || i !== open)) {
      list.push({ first: open, last: i, cues: [], old: list.length + 1 });
      open = null;
    }
  }
}

// Place each cue on a span: an existing one it falls in, or a new one-word span
const padNote = (ms: number) => ` pad=${(Math.round(ms / 10) / 100).toFixed(2)}`;
let explicitPads = 0;
let reused = 0;
for (const q of merged) {
  const w = words[q.word];
  const list = spans.get(w.para)!;
  let span = list.find((s) => s.first <= q.word && q.word <= s.last);
  let base: number;
  if (span) {
    reused++;
    base = words[span.first].timeMs ?? q.atMs;
  } else {
    span = { first: q.word, last: q.word, cues: [] };
    list.push(span);
    base = w.timeMs ?? q.atMs;
  }
  const fired = base + DECK_PAD_MS;
  let cue = q.action;
  if (Math.abs(q.atMs - fired) > PAD_TOLERANCE_MS) {
    cue += padNote(q.atMs - base);
    explicitPads++;
  }
  span.cues.push(cue);
}

// Rewrite: bold the new spans, renumber the touched paragraphs' cues, append the new cues
const out = [...lines];
const edits = new Map<number, { at: number; text: string }[]>(); // line → insertions
const insert = (line: number, at: number, text: string) => edits.set(line, [...(edits.get(line) ?? []), { at, text }]);
const renumber = new Map<number, Map<number, number>>(); // para → old → new
const appended = new Map<number, string[]>(); // para → new cue lines
for (const [p, list] of spans) {
  if (!list.some((s) => s.old === undefined || s.cues.length)) continue;
  list.sort((a, b) => a.first - b.first);
  const map = new Map<number, number>();
  const add: string[] = [];
  for (const [k, s] of list.entries()) {
    if (s.old !== undefined) map.set(s.old, k + 1);
    else {
      insert(words[s.first].line, words[s.first].start, "**");
      insert(words[s.last].line, words[s.last].end, "**");
    }
    for (const c of s.cues) add.push(`> [${String(k + 1)}]: ${c}`);
  }
  renumber.set(p, map);
  appended.set(p, add);
}
for (const [li, ins] of edits) {
  let l = out[li];
  for (const { at, text } of ins.sort((a, b) => b.at - a.at)) l = l.slice(0, at) + text + l.slice(at);
  out[li] = l;
}
// cue lines: renumber those under a touched paragraph, and append the new ones after them
const paraOfLine = new Map<number, number>();
for (const w of words) paraOfLine.set(w.line, w.para);
const result: string[] = [];
let cur = -1;
const flush = () => {
  if (cur >= 0 && appended.has(cur)) result.push(...appended.get(cur)!);
  appended.delete(cur);
};
for (const [li, l] of out.entries()) {
  const t = l.trim();
  if (paraOfLine.has(li)) {
    if (paraOfLine.get(li) !== cur) flush();
    cur = paraOfLine.get(li)!;
    result.push(l);
    continue;
  }
  const m = /^(\s*>\s*\[)(\d+)(\]:.*)$/.exec(l);
  if (m && cur >= 0) {
    const map = renumber.get(cur);
    result.push(map ? `${m[1]}${String(map.get(Number(m[2])) ?? m[2])}${m[3]}` : l);
    continue;
  }
  if (t === "" || !t.startsWith(">")) flush();
  result.push(l);
}
flush();

const touched = [...renumber.keys()].length;
console.log(
  `${String(recorded.length)} recorded clicks → ${String(merged.length)} cues in ${String(touched)} paragraphs ` +
    `(${String(reused)} on existing anchors, ${String(explicitPads)} with explicit pad)`,
);
if (args.includes("--write")) {
  writeFileSync(scriptPath, result.join("\n"));
  console.log(`wrote ${scriptPath}`);
} else {
  process.stdout.write(result.join("\n"));
}
