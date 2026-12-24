/**
 * lib/episode/legal-cut.ts — is a draft a clean cut of its transcripts? The gate `descript sync` and
 * `descript pull` hold a draft to before they write it (a draft on disk is the only copy), and what
 * `descript check` reports.
 *
 * One rule, for every sequence: each kept piece of a line says words its speaker says in a row, in a
 * sequence that speaker is in. Punctuation and capitals are not part of it, because the build matches
 * words: a piece that has the words and is written otherwise than its transcript is listed (`differs`),
 * and passes. Nor is where the words are: a draft may put its lines and its pieces in any order, and
 * which place of several a line means is lib/episode/takes.ts's.
 */

import { advice, EPISODE } from "../command-line.js";
import { draftModel } from "../build/draft-model.js";
import { pushTo } from "../maps.js";
import { draftReader, readingOf, type Sources } from "./sources.js";
import { parse, textOf, type Tok } from "./sync-text.js";

export interface LegalVerdict {
  ok: boolean;
  /** the verdict in a line */
  line: string;
  /** the pieces that are no cut, each with its line and why */
  bad: string[];
  /** the pieces that are, written otherwise than the transcript has them */
  differs: string[];
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim();
const clip = (text: string) => JSON.stringify(text.length > 90 ? `${text.slice(0, 87)}...` : text);

/** Is a draft a clean cut of its sources? `said`: lines (1-based) that are heard from a clip of no
 *  source (comp-plays.ts `saidApart`): no transcript has them, and none is asked. Throws when a
 *  transcript does not say whose words it has. */
export function legalCut(draft: string, sources: Sources<string>, said: readonly number[] = []): LegalVerdict {
  // the words of each speaker of each sequence, in a row: what others say in between is not theirs
  const runs = sources.flatMap((s) => {
    const { lines, toks, span, labels } = parse(s.transcript, readingOf(s));
    const name = new Map([...span].map(([line, [a]]) => [toks[a].spk, (labels.get(line) ?? "").replace(/^>\s*|[:*\s]+$/g, "")]));
    const by = new Map<string, Tok[]>();
    for (const t of toks) pushTo(by, t.spk, t);
    return [...by].map(([spk, own]) => ({ spk, name: name.get(spk) || "the unlabelled speaker", lines, toks: own }));
  });
  const starts = new Map<string, { run: (typeof runs)[number]; i: number }[]>();
  for (const run of runs) run.toks.forEach((t, i) => pushTo(starts, t.norm, { run, i }));

  const read = draftReader(sources);
  const bad: string[] = [], differs: string[] = [];
  let lines = 0;
  for (const l of draftModel(draft).lines) {
    const spk = read(l);
    if (spk === undefined || !l.pieces.length || said.includes(l.first)) continue;
    lines++;
    for (const p of l.pieces) {
      const norms = p.words.map((w) => w.norm);
      if (!norms.length) continue;
      const places = (starts.get(norms[0]) ?? []).filter(({ run: { toks }, i }) => norms.every((n, k) => toks[i + k]?.norm === n));
      const own = places.filter(({ run }) => run.spk === spk);
      const at = `  line ${l.first} ${clip(squash(p.text))}`;
      if (own.length) {
        if (!own.some(({ run, i }) => squash(textOf(run, i, i + norms.length - 1)).includes(squash(p.text)))) differs.push(at);
        continue;
      }
      const why = !runs.some((r) => r.spk === spk) ? `no sequence has a speaker "${l.speaker ?? spk}"` : places.length ? `the transcript has it as ${places[0].run.name}` : "not said in a row";
      bad.push(`${at} — ${why}`);
    }
  }
  const line = bad.length ? `ILLEGAL — ${bad.length} piece(s) say words their speaker does not say in a row` : `LEGAL — all ${lines} lines say words their speakers say in a row`;
  return { ok: bad.length === 0, line, bad, differs };
}

/** What `descript pull` does with a pulled draft: write it or not, its exit code, what it says. */
export function pullDecision(v: LegalVerdict, force: boolean, names: { draft: string; transcript: string }): { write: boolean; exit: 0 | 1; message: string } {
  if (v.ok) return { write: true, exit: 0, message: `Written. ${names.draft} is a clean cut of ${names.transcript}` };
  const why = [`  ${v.line}`, ...v.bad].join("\n");
  if (force) return { write: true, exit: 1, message: `Written (--force), though ${names.draft} is not a clean cut of ${names.transcript}:\n${why}\nWritten (--force), with the ${v.bad.length} piece(s) above.` };
  return { write: false, exit: 1, message: `Not written: the draft would not be a clean cut of ${names.transcript}.\n${why}\nNot written: ${advice("check", EPISODE, { flags: { offline: true } })} lists what is wrong in the draft as it is. --force writes it anyway.` };
}
