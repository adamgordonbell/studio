/**
 * lib/episode/chain-check.ts — the episode chain check, in memory: does a document (not yet
 * saved) still agree with the episode's files, and would a fix leave it agreeing worse?
 *
 * `descript check` (cli/check-episode.ts) holds each link of an episode to its rule against
 * the project on Descript. `descript fix-run` needs the same question asked of a document it
 * has only in memory, before and after each fix, so this answers the two links that depend on
 * the project, with the same code their commands use:
 *
 *   sequence = transcript      the sequence's text is the transcript file, word for word
 *                              (what `descript sync` would change: `syncText(...).differences`)
 *   composition = draft (c)    the composition plays what its draft says, both ways round
 *                              (what `descript pull` would change: `pullComposition(...).changes`)
 *
 * The file-only links (a draft is a legal cut, written as its transcript) are left out: no Descript edit
 * changes them, and they need the episode-format tool.
 *
 * FOLLOWING. A fix on the sequence changes its words; after a real edit `descript sync` and
 * `descript pull` carry that change into the files (lib/episode/follow.ts). Judged against the
 * files as they were, every such fix would "break" the first link. So a fix is judged against
 * the files as they would be after following it (`followFiles`): the transcript and its drafts
 * are synced when the transcript was in step before the fix, and a draft that said what its
 * composition played before the fix is pulled. What is left over is what the fix broke. Where
 * the real `sync` or `pull` would refuse to write (`followFilesChecked`), the files stay as they
 * were and the refusal is reported: that link cannot be brought back in step.
 */

import type { DescriptDocument } from "../types.js";
import { sourceMarkdown } from "./sequence-markdown.js";
import { mapTranscripts, readingOf, type Source, type Sources } from "./sources.js";
import { parse, syncText } from "./sync-text.js";
import { inStep, outOfStep, pullComposition, saidApart } from "./comp-plays.js";

/** The episode's files, as text. */
export interface ChainFiles {
  /** the sources with their transcripts; undefined when data.toml names none, or a file is missing */
  sources?: Sources<string>;
  /** each composition with the text of its draft (drafts cut from those transcripts) */
  comps: { name: string; draft: string }[];
}

export type Verdict = "ok" | "fail" | "skip";

export interface Link {
  link: string;
  verdict: Verdict;
  /** places that differ (0 when ok or skipped) */
  failing: number;
  detail: string;
}

const seqLink = "sequence = transcript";
/** The link of one sequence: named when the episode has several. */
export const sequenceLink = (sources: Sources<unknown>, s: Source<unknown>): string => (sources.length > 1 && s.sequence ? `${seqLink} (${s.sequence})` : seqLink);
const compLink = (name: string) => `composition = draft (${name})`;

/** A source's sequence as markdown, or the reason it has none. Read from a copy: resolving clamps a
 *  document in place, and the caller's may be shared or frozen. */
function seqMarkdown(doc: DescriptDocument, source: Source): string | Error {
  try {
    return sourceMarkdown(structuredClone(doc), source);
  } catch (e) {
    return e as Error;
  }
}

/** How many places a composition and its draft differ, or why it cannot be said. */
async function compDiffers(doc: DescriptDocument, sources: Sources<string>, { name, draft }: { name: string; draft: string }): Promise<number | Error> {
  try {
    const p = await pullComposition(structuredClone(doc), sources, name, draft);
    return outOfStep(p);
  } catch (e) {
    return e as Error;
  }
}

/** Each link, judged on `doc` against `files`. */
export async function chainLinks(doc: DescriptDocument, files: ChainFiles): Promise<Link[]> {
  const out: Link[] = [];
  const { sources } = files;
  if (!sources) {
    out.push({ link: seqLink, verdict: "skip", failing: 0, detail: "no sequence transcript" });
    for (const c of files.comps) out.push({ link: compLink(c.name), verdict: "skip", failing: 0, detail: "no sequence transcript" });
    return out;
  }
  for (const source of sources) {
    const link = sequenceLink(sources, source);
    const md = seqMarkdown(doc, source);
    if (md instanceof Error) out.push({ link, verdict: "fail", failing: 1, detail: md.message });
    else {
      const n = sourceDrift(source, md).differences;
      out.push({ link, verdict: n ? "fail" : "ok", failing: n, detail: n ? `${n} place(s) differ` : "" });
    }
  }
  const names = new Set((doc.compositions ?? []).map((c) => c.name ?? "?"));
  for (const c of files.comps) {
    if (!names.has(c.name)) {
      out.push({ link: compLink(c.name), verdict: "fail", failing: 1, detail: "no such composition" });
      continue;
    }
    const n = await compDiffers(doc, sources, c);
    // a transcript is not its sequence's text: as `descript check`, this link waits on the first
    if (n instanceof Error) out.push({ link: compLink(c.name), verdict: "skip", failing: 0, detail: n.message });
    else out.push({ link: compLink(c.name), verdict: n ? "fail" : "ok", failing: n, detail: n ? `${n} line(s) differ` : "" });
  }
  return out;
}

/** Where a source's transcript is not `markdown`, its sequence's text. */
export const sourceDrift = (source: Source, markdown: string) => syncText(source.transcript, markdown, undefined, readingOf(source));

/** Where a source's transcript is not its sequence's text in the project; undefined when it cannot be read. */
export function driftIn(doc: DescriptDocument, source: Source): ReturnType<typeof sourceDrift> | undefined {
  const md = seqMarkdown(doc, source);
  return md instanceof Error ? undefined : sourceDrift(source, md);
}
/** The first source whose transcript is not its sequence's text, in words or in who says them: until a `sync`
 *  nothing can be told of a draft cut from it. */
export const staleSource = (doc: DescriptDocument, sources: Sources<string>): Source | undefined =>
  sources.find((s) => sourceDrift(s, sourceMarkdown(structuredClone(doc), s)).differences > 0);
/** Said by a command that then stops. `sync`: the line that runs it. */
export const staleText = (s: Source, sync: string): string => `The transcript of ${s.sequence ? `"${s.sequence}"` : "the sequence"} is not its text any more: run ${sync} first.`;

/** Is a draft a clean cut of its sources (lib/episode/legal-cut.ts `legalCut`)? Passed in, so tests
 *  and callers without the episode-format tool can stand in for it. `said`: lines a clip of no
 *  source is heard saying. */
export type LegalCheck = (draft: string, sources: Sources<string>, said?: readonly number[]) => { ok: boolean; line: string };

/** The files as `descript sync` and `descript pull` would leave them after the edit that took
 *  `before` to `after` (see the header): only the change the edit made is carried. */
export async function followFiles(files: ChainFiles, before: DescriptDocument, after: DescriptDocument): Promise<ChainFiles> {
  return (await followFilesChecked(files, before, after)).files;
}

/** One source's text carried into its transcript and the drafts. */
export function syncSource(sources: Sources<string>, source: Source, markdown: string, drafts: readonly string[]) {
  const own = sourceDrift(source, markdown), reading = readingOf(source);
  const elsewhere = sources.filter((s) => s !== source).map((s) => parse(s.transcript, readingOf(s)));
  const cut = drafts.map((d) => syncText(source.transcript, markdown, d, reading, elsewhere));
  return { own, cut, sources: mapTranscripts(sources, (t, s) => (s === source ? own.transcript : t)) };
}

/**
 * `followFiles`, and what the real commands would REFUSE to write. `descript sync` writes
 * nothing when a patched transcript would still differ from its sequence, or when a draft is
 * not a clean cut of the transcripts before or after the patch; `descript pull` writes nothing
 * when it cannot pull or the pulled draft is not a clean cut. A refused follow leaves the files
 * as they were, so the link it would have mended stays broken: the caller treats it as worse.
 * The clean-cut checks need `legal`; without it only the in-process
 * refusals are modelled.
 */
export async function followFilesChecked(
  files: ChainFiles,
  before: DescriptDocument,
  after: DescriptDocument,
  legal?: LegalCheck,
): Promise<{ files: ChainFiles; refused: string[] }> {
  const refused: string[] = [];
  const keep = { files, refused };
  if (!files.sources) return keep;
  const old = files.sources;
  const now = new Map<number, string>(); // each source (its place in the list) whose text the edit changed
  for (const [i, s] of old.entries()) {
    const was = seqMarkdown(before, s), is = seqMarkdown(after, s);
    if (was instanceof Error || is instanceof Error) return keep;
    // a transcript already out of step has differences of its own: syncing would carry those too
    if (sourceDrift(s, was).differences !== 0) return keep;
    if (is !== was) now.set(i, is);
  }
  const held = new Set<string>();
  const said = new Map<string, number[]>();
  for (const c of files.comps) {
    try {
      const p = await pullComposition(structuredClone(before), old, c.name, c.draft);
      said.set(c.name, saidApart(p));
      if (inStep(p)) held.add(c.name);
    } catch {
      // no such composition: nothing to follow
    }
  }
  let sources = old;
  let comps = files.comps;
  for (const [i, md] of now) {
    // sync writes when the words differ or only the paragraph breaks do (the link itself is words only)
    const r = syncSource(sources, sources[i], md, comps.map((c) => c.draft));
    if (r.own.differences === 0 && r.own.breaks === 0) continue;
    const patched = comps.map((c, i) => ({ name: c.name, draft: r.cut[i].draft }));
    const why: string[] = [];
    const leftAfter = sourceDrift(r.sources[i], md);
    const left = leftAfter.differences + leftAfter.breaks;
    if (left > 0) why.push(`sync: the patched transcript would still differ from the sequence in ${left} place(s)`);
    if (legal) {
      for (const c of comps) {
        const v = legal(c.draft, sources, said.get(c.name));
        if (!v.ok) why.push(`sync: the draft of "${c.name}" is not a clean cut before the patch (${v.line})`);
      }
      for (const c of patched) {
        const v = legal(c.draft, r.sources, said.get(c.name));
        if (!v.ok) why.push(`sync: the draft of "${c.name}" would not be a clean cut after the patch (${v.line})`);
      }
    }
    // the real sync writes nothing at all then, and nothing after it (pull) runs either
    if (why.length) return { files, refused: why };
    ({ sources } = r);
    comps = patched;
  }
  const out: ChainFiles["comps"] = [];
  for (const c of comps) {
    out.push(c);
    if (!held.has(c.name)) continue;
    try {
      const pulled = await pullComposition(structuredClone(after), sources, c.name, c.draft);
      if (pulled.draft === c.draft) continue;
      const v = legal?.(pulled.draft, sources, pulled.saidInDraft);
      if (v && !v.ok) refused.push(`pull "${c.name}": the pulled draft would not be a clean cut (${v.line})`);
      else out[out.length - 1] = { name: c.name, draft: pulled.draft };
    } catch (e) {
      refused.push(`pull "${c.name}": ${(e as Error).message}`);
    }
  }
  return { files: { ...files, sources, comps: out }, refused };
}

/** Is `after` worse than `before`? Worse means: a link that held (ok) no longer does (fails or
 *  can no longer be checked), or a link has more places that differ than it had. */
export function chainWorse(before: Link[], after: Link[]): string[] {
  const why: string[] = [];
  for (const a of after) {
    const b = before.find((x) => x.link === a.link);
    if (!b) continue;
    if (b.verdict === "ok" && a.verdict !== "ok") why.push(`${a.link}: held, now ${a.verdict === "fail" ? `fails (${a.detail})` : `cannot be checked (${a.detail})`}`);
    else if (a.failing > b.failing) why.push(`${a.link}: ${b.failing} → ${a.failing} place(s) differ`);
  }
  return why;
}
