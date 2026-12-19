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
 * composition played before the fix is pulled. What is left over is what the fix broke.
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
function compDiffers(doc: DescriptDocument, files: ChainFiles, name: string, draft: string): number | Error {
  try {
    return pullComposition(structuredClone(doc), files.sequenceName, name, files.transcript!, draft).changes.length;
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
    const n = compDiffers(doc, files, c.name, c.draft);
    // the transcript is not the sequence's text: as `descript check`, this link waits on the first
    if (n instanceof Error) out.push({ link: compLink(c.name), verdict: "skip", failing: 0, detail: n.message });
    else out.push({ link: compLink(c.name), verdict: n ? "fail" : "ok", failing: n, detail: n ? `${n} line(s) differ` : "" });
  }
  return out;
}

/** The files as `descript sync` and `descript pull` would leave them after the edit that took
 *  `before` to `after` (see the header): only the change the edit made is carried. */
export function followFiles(files: ChainFiles, before: DescriptDocument, after: DescriptDocument): ChainFiles {
  if (files.transcript === undefined) return files;
  const mdBefore = seqMarkdown(before, files.sequenceName);
  const mdAfter = seqMarkdown(after, files.sequenceName);
  if (mdBefore instanceof Error || mdAfter instanceof Error) return files;
  // a transcript already out of step has differences of its own: syncing would carry those too
  if (syncText(files.transcript, mdBefore).differences !== 0) return files;
  const inStep = new Set(files.comps.filter((c) => compDiffers(before, files, c.name, c.draft) === 0).map((c) => c.name));
  let transcript = files.transcript;
  let comps = files.comps;
  if (mdAfter !== mdBefore) {
    transcript = syncText(files.transcript, mdAfter).transcript;
    comps = files.comps.map((c) => ({ name: c.name, draft: syncText(files.transcript!, mdAfter, c.draft).draft ?? c.draft }));
  }
  const synced: ChainFiles = { ...files, transcript, comps };
  return {
    ...synced,
    comps: comps.map((c) => {
      if (!inStep.has(c.name)) return c;
      try {
        return { name: c.name, draft: pullComposition(structuredClone(after), files.sequenceName, c.name, transcript, c.draft).draft };
      } catch {
        return c;
      }
    }),
  };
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
