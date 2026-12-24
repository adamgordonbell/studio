/**
 * heard-oracle.ts — what a composition says out loud, against what its draft says: an answer that shares
 * no code with the one `check`, `pull` and `apply` give (lib/episode/comp-plays.ts), so a mistake there is
 * not repeated here.
 *
 *   heard   each clip in playing order, the words of its recording whose middle is in the clip's range,
 *           whoever speaks
 *   said    the draft's words in order, read here with a few regular expressions
 *
 * The two are put side by side word by word, alike but for case and punctuation, and each place they
 * differ is given one of the names below.
 */
import { resolveProject } from "../doc-helpers.js";
import type { DescriptDocument } from "../types.js";

/** One word of either side. `who` is a speaker's name in lower case, "" for a bare paragraph's. */
interface Word { key: string; text: string; who: string }
export interface Said extends Word { line: number }
export interface Heard extends Word { clip: number; ref: string; t0: number; t1: number; /** the clip plays no sequence, or is text: its words are its own */ apart?: "text" | "other" }
export interface Difference {
  what: "over each other" | "other speaker" | "still text" | "filler" | "clip edge" | "inside a clip" | "written otherwise" | "not heard";
  /** the draft's line, or the one before when only the composition has the words */
  line: number;
  draft: string;
  plays: string;
  at?: number;
}

const FILLERS = new Set(["um", "uh", "umm", "uhm", "uhh", "er", "erm", "ah", "hmm", "hm", "mm"]);
const keys = (text: string): string[] => text.toLowerCase().replace(/[‘’]/g, "'").replace(/[-–—]+/g, " ").split(/\s+/).map((w) => w.replace(/[^a-z0-9']/g, "").replace(/^'+|'+$/g, "")).filter(Boolean);
const wordsOf = (text: string) => text.split(/\s+/).flatMap((w) => keys(w).map((key) => ({ key, text: w })));

/** The draft's words: no comment, heading, label, `{@t}`, ` ... ` or struck word. */
export function draftSays(draft: string): Said[] {
  const bare = draft.replace(/<!--[^]*?-->/g, (c) => c.replace(/[^\n]/g, "")).replace(/~~[^~]*~~/g, "");
  let who = "";
  return bare.split("\n").flatMap((text, i) => {
    if (!text.trim()) who = "";
    if (/^\s*#/.test(text)) return [];
    const label = /^\s*>\s*(?:\*\*)?([^:*]{1,40}):(?:\*\*)?/.exec(text);
    if (label) who = label[1].trim().toLowerCase();
    return wordsOf(text.slice(label?.[0].length ?? 0).replace(/\{@[^}]*\}/g, "")).map((w) => ({ ...w, who, line: i + 1 }));
  });
}

/** What the composition plays, a word at a time. */
export function compositionSays(doc: DescriptDocument, comp: string): Heard[] {
  const project = resolveProject(doc);
  const taus = doc.compositions.find((c) => c.name === comp)?.timeline.superTau.taus;
  if (!taus) throw new Error(`no composition ${comp}`);
  const tapes = new Map(project.sequences.map((s) => [s.mediaRef.id as string, s.formattedWords]));
  const name = (id: string | undefined) => project.voiceMap.byId.get(id ?? "")?.toLowerCase() ?? "";
  return taus.flatMap((t, clip): Heard[] => {
    if (t.isBlocked) return [];
    const a = t.audioSegment, tape = a?.mediaRefId && !t.isScriptClip ? tapes.get(a.mediaRefId) : undefined;
    // a line that is text names its speaker: "[Sam] And then"
    const [, who = "", text] = /^\s*(?:\[([^\]]+)\])?([^]*)$/.exec(t.text?.string ?? "") ?? [];
    if (!a || !tape) return wordsOf(text).map((w) => ({ ...w, who: who.toLowerCase(), clip, ref: "", t0: 0, t1: 0, apart: a?.mediaRefId && !t.isScriptClip ? "other" : "text" }));
    return tape
      .filter((w) => { const middle = (w.startTime + w.endTime) / 2; return middle >= a.offset && middle < a.offset + a.duration; })
      .flatMap((w) => wordsOf(w.bare).map((k) => ({ ...k, who: name(w.speaker?.speakerId), clip, ref: a.mediaRefId as string, t0: w.startTime, t1: w.endTime })));
  });
}

/** Longest common run of words in order, the plain table; `[i, j]` where the two are the same word. */
function pairs(a: readonly Word[], b: readonly Heard[]): [number, number][] {
  let from = 0, ends = 0;
  // not past text with no sound: the clip that says the same words may stand beside it
  const plain = (w: Word, h: Heard) => w.key === h.key && h.apart !== "text";
  while (from < a.length && from < b.length && plain(a[from], b[from])) from++;
  while (ends < a.length - from && ends < b.length - from && plain(a[a.length - 1 - ends], b[b.length - 1 - ends])) ends++;
  const [n, m] = [a.length - from - ends, b.length - from - ends], best = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  // of two ways as long, the one that is heard, and that keeps a line's words with the speaker who says them
  const worth = (i: number, j: number) => (a[from + i].key !== b[from + j].key ? 0 : b[from + j].apart === "text" ? 1 : !a[from + i].who || !b[from + j].who || a[from + i].who === b[from + j].who ? 4 : 1);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], worth(i, j) && best[i + 1][j + 1] + worth(i, j));
  const out: [number, number][] = Array.from({ length: from }, (_, i) => [i, i]);
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (worth(i, j) && best[i][j] === best[i + 1][j + 1] + worth(i, j)) out.push([from + i++, from + j++]);
    else if (best[i][j] === best[i + 1][j]) i++;
    else j++;
  }
  for (let k = ends; k > 0; k--) out.push([a.length - k, b.length - k]);
  return out;
}

/** Every place the composition and the draft differ, each with its name. `silent`: no sequence is the bare
 *  paragraphs', so they are text on both sides and are left out of both. */
export function differences(doc: DescriptDocument, comp: string, draft: string, { silent = false } = {}): Difference[] {
  const said = draftSays(draft).filter((w) => !silent || w.who), heard = compositionSays(doc, comp).filter((w) => !silent || w.apart !== "text" || w.who), out: Difference[] = [];
  let i = 0, j = 0;
  for (const [a, b] of [...pairs(said, heard), [said.length, heard.length] as [number, number]]) {
    if (a > i || b > j) out.push(...named(said.slice(i, a), heard.slice(j, b), said[i - 1] as Said | undefined, heard[j - 1] as Heard | undefined, heard[b] as Heard | undefined));
    [i, j] = [a + 1, b + 1];
    // the same words, and no sound
    if (a < said.length && heard[b].apart === "text") out.push({ what: "still text", line: said[a].line, draft: said[a].text, plays: "" });
  }
  return out;

  function named(gone: Said[], put: Heard[], before: Said | undefined, prev: Heard | undefined, next: Heard | undefined): Difference[] {
    const all = put.filter((w) => !w.apart); // a clip of no sequence is listed by the commands, and compared with nothing
    const row = { line: gone[0]?.line ?? before?.line ?? 0, draft: gone.map((w) => w.text).join(" "), plays: all.map((w) => w.text).join(" "), ...(all.length ? { at: all[0].t0 } : {}) };
    if (!all.length) return gone.every((w) => FILLERS.has(w.key)) ? [] : [{ what: "not heard", ...row }];
    const who = gone[0]?.who ?? before?.who;
    const mine = all.filter((w) => !w.who || !who || w.who === who || next?.who === w.who && next.clip !== w.clip);
    if (!gone.length && !mine.length) {
      const over = [prev, next].some((k) => k && k.ref === all[0].ref && k.who !== all[0].who && all.some((w) => w.t0 < k.t1 - 1e-6 && w.t1 > k.t0 + 1e-6));
      return [{ what: over ? "over each other" : "other speaker", ...row }];
    }
    if (gone.length) return [{ what: gone.every((w) => FILLERS.has(w.key)) && all.every((w) => FILLERS.has(w.key)) ? "filler" : "written otherwise", ...row }];
    if (all.every((w) => FILLERS.has(w.key))) return [{ what: "filler", ...row }];
    return [{ what: prev?.clip === all[0].clip && next?.clip === all[all.length - 1].clip ? "inside a clip" : "clip edge", ...row }];
  }
}
