/**
 * sequence-sync-marker.ts — "the tape carries these words" receipt for episode_status.
 *
 * `dump --sequence --output <writing/N/transcript.md>` and `replace-sequence-transcript` both end
 * with the project's sequence and the markdown holding the same words. Each writes
 * `<dir of the markdown>/output/sequence-sync.json` (only when that output/ dir exists — the
 * episode's draft folder) with a hash of the markdown's spoken words. An external status check
 * (outside this repo) recomputes the
 * same hash from transcript.md: equal → the sequence matches the transcript; different → someone
 * edited the words since, push again before the build. Headings, blank lines and paragraph breaks
 * don't change the hash; words do.
 *
 * Hash contract (keep in step with episode_status._sequence_words_hash): lines starting with ">",
 * speaker label (`> Name:`) stripped, lower-cased, tokens /[a-z0-9']+/g, joined by single spaces, sha256 hex.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export function sequenceWordsHash(markdown: string): { hash: string; words: number } {
  const toks: string[] = [];
  for (const line of markdown.split("\n")) {
    if (!line.startsWith(">")) continue;
    // Speaker label stripped: a paragraph split (one `> Guest:` line becoming two) is not a word change.
    toks.push(...(line.replace(/^>\s*[^:\n]{1,40}:\s*/, "").toLowerCase().match(/[a-z0-9']+/g) ?? []));
  }
  return { hash: crypto.createHash("sha256").update(toks.join(" ")).digest("hex"), words: toks.length };
}

/** Write the marker beside `markdownPath` if its folder has an output/ dir. Returns the marker path or null. */
export function writeSequenceSyncMarker(markdownPath: string, markdown: string, i: { project: string; projectName: string; op: string }): string | null {
  const dir = path.join(path.dirname(path.resolve(markdownPath)), "output");
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return null;
  const { hash, words } = sequenceWordsHash(markdown);
  const marker = path.join(dir, "sequence-sync.json");
  fs.writeFileSync(
    marker,
    JSON.stringify({ project: i.project, projectName: i.projectName, op: i.op, at: new Date().toISOString(), transcript: path.basename(markdownPath), wordsHash: hash, words }, null, 2) + "\n",
  );
  return marker;
}
