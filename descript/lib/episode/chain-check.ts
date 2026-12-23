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
 * The two file-only links (a draft is a legal cut, in place) are left out: no Descript edit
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
import { sequenceMarkdown } from "./sequence-markdown.js";
import { syncText } from "./sync-text.js";
import { pullComposition } from "./comp-plays.js";

/** The episode's files, as text. */
export interface ChainFiles {
  /** undefined = the multi-track sequence */
  sequenceName?: string;
  /** the sequence's transcript file; undefined when data.toml names none */
  transcript?: string;
  /** each composition with the text of its draft (drafts cut from that transcript) */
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
const compLink = (name: string) => `composition = draft (${name})`;

/** The sequence's markdown, or the reason it has none. Read from a copy: resolving clamps a
 *  document in place, and the caller's may be shared or frozen. */
function seqMarkdown(doc: DescriptDocument, name: string | undefined): string | Error {
  try {
    return sequenceMarkdown(structuredClone(doc), name, {});
  } catch (e) {
    return e as Error;
  }
}

/** How many places a composition and its draft differ, or why it cannot be said. */
function compDiffers(doc: DescriptDocument, sequenceName: ChainFiles["sequenceName"], transcript: string, { name, draft }: { name: string; draft: string }): number | Error {
  try {
    return pullComposition(structuredClone(doc), sequenceName, name, transcript, draft).changes.length;
  } catch (e) {
    return e as Error;
  }
}

/** Each link, judged on `doc` against `files`. */
export function chainLinks(doc: DescriptDocument, files: ChainFiles): Link[] {
  const out: Link[] = [];
  if (files.transcript === undefined) {
    out.push({ link: seqLink, verdict: "skip", failing: 0, detail: "no sequence transcript" });
    for (const c of files.comps) out.push({ link: compLink(c.name), verdict: "skip", failing: 0, detail: "no sequence transcript" });
    return out;
  }
  const md = seqMarkdown(doc, files.sequenceName);
  if (md instanceof Error) out.push({ link: seqLink, verdict: "fail", failing: 1, detail: md.message });
  else {
    const n = syncText(files.transcript, md).differences;
    out.push({ link: seqLink, verdict: n ? "fail" : "ok", failing: n, detail: n ? `${n} place(s) differ` : "" });
  }
  const names = new Set((doc.compositions ?? []).map((c) => c.name ?? "?"));
  for (const c of files.comps) {
    if (!names.has(c.name)) {
      out.push({ link: compLink(c.name), verdict: "fail", failing: 1, detail: "no such composition" });
      continue;
    }
    const n = compDiffers(doc, files.sequenceName, files.transcript, c);
    // the transcript is not the sequence's text: as `descript check`, this link waits on the first
    if (n instanceof Error) out.push({ link: compLink(c.name), verdict: "skip", failing: 0, detail: n.message });
    else out.push({ link: compLink(c.name), verdict: n ? "fail" : "ok", failing: n, detail: n ? `${n} line(s) differ` : "" });
  }
  return out;
}

/** Is a draft a clean cut of a transcript (lib/episode/legal-cut.ts `legalCutText`)? Passed
 *  in, so tests and callers without the episode-format tool can stand in for it. */
export type LegalCheck = (draft: string, transcript: string) => { ok: boolean; line: string };

/** The files as `descript sync` and `descript pull` would leave them after the edit that took
 *  `before` to `after` (see the header): only the change the edit made is carried. */
export function followFiles(files: ChainFiles, before: DescriptDocument, after: DescriptDocument): ChainFiles {
  return followFilesChecked(files, before, after).files;
}

/**
 * `followFiles`, and what the real commands would REFUSE to write. `descript sync` writes
 * nothing when its patched transcript would still differ from the sequence, or when a draft is
 * not a clean cut of the transcript before or after the patch; `descript pull` writes nothing
 * when it cannot pull or the pulled draft is not a clean cut. A refused follow leaves the files
 * as they were, so the link it would have mended stays broken: the caller treats it as worse.
 * The clean-cut checks need `legal` (the episode-format tool); without it only the in-process
 * refusals are modelled.
 */
export function followFilesChecked(
  files: ChainFiles,
  before: DescriptDocument,
  after: DescriptDocument,
  legal?: LegalCheck,
): { files: ChainFiles; refused: string[] } {
  const refused: string[] = [];
  const keep = { files, refused };
  if (files.transcript === undefined) return keep;
  const mdBefore = seqMarkdown(before, files.sequenceName);
  const mdAfter = seqMarkdown(after, files.sequenceName);
  if (mdBefore instanceof Error || mdAfter instanceof Error) return keep;
  // a transcript already out of step has differences of its own: syncing would carry those too
  if (syncText(files.transcript, mdBefore).differences !== 0) return keep;
  const old = files.transcript;
  const inStep = new Set(files.comps.filter((c) => compDiffers(before, files.sequenceName, old, c) === 0).map((c) => c.name));
  let transcript = old;
  let comps = files.comps;
  // sync writes when the words differ or only the paragraph breaks do (the link itself is words only)
  const toSync = mdAfter !== mdBefore ? syncText(files.transcript, mdAfter) : undefined;
  if (toSync && (toSync.differences > 0 || toSync.breaks > 0)) {
    const synced = toSync;
    const patched = files.comps.map((c) => ({ name: c.name, draft: syncText(old, mdAfter, c.draft).draft }));
    const why: string[] = [];
    const leftAfter = syncText(synced.transcript, mdAfter);
    const left = leftAfter.differences + leftAfter.breaks;
    if (left > 0) why.push(`sync: the patched transcript would still differ from the sequence in ${left} place(s)`);
    if (legal) {
      for (const c of files.comps) {
        const v = legal(c.draft, files.transcript);
        if (!v.ok) why.push(`sync: the draft of "${c.name}" is not a clean cut before the patch (${v.line})`);
      }
      for (const c of patched) {
        const v = legal(c.draft, synced.transcript);
        if (!v.ok) why.push(`sync: the draft of "${c.name}" would not be a clean cut after the patch (${v.line})`);
      }
    }
    // the real sync writes nothing at all then, and nothing after it (pull) runs either
    if (why.length) return { files, refused: why };
    transcript = synced.transcript;
    comps = patched;
  }
  const out = comps.map((c) => {
    if (!inStep.has(c.name)) return c;
    try {
      const pulled = pullComposition(structuredClone(after), files.sequenceName, c.name, transcript, c.draft);
      if (pulled.changes.length === 0) return c;
      const v = legal?.(pulled.draft, transcript);
      if (v && !v.ok) {
        refused.push(`pull "${c.name}": the pulled draft would not be a clean cut (${v.line})`);
        return c;
      }
      return { name: c.name, draft: pulled.draft };
    } catch (e) {
      refused.push(`pull "${c.name}": ${(e as Error).message}`);
      return c;
    }
  });
  return { files: { ...files, transcript, comps: out }, refused };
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
