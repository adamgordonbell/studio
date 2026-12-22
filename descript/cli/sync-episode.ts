/**
 * sync-episode.ts — After a sequence edit, bring the episode's transcript and drafts back in step.
 *
 * Usage:
 *   descript sync [<episode folder> | <data.toml> | <episode number>] [--dry-run] [--force]
 *
 * An edit that moves audio on the sequence (a crosstalk spread, by the batch or by hand in
 * FST; a redact) changes a few words of the sequence's text. This reads the sequence as it
 * now is and patches the files the episode's data.toml names (lib/episode/pointers.ts), only
 * where the text changed (lib/episode/sync-text.ts):
 *
 *   the transcript   touched lines are swapped for the sequence's own; the rest is untouched
 *   each draft       a kept piece the change falls inside is re-cut over the same stretch of
 *                    the new text; every other piece is untouched
 *
 * It then prints what it could not decide: words that appeared at the very edge of a kept
 * piece (should the cut grow?), and pieces it could not place. Nothing here edits Descript.
 * The composition is still the old cut: run `descript build --draft <draft> --replace` for a
 * draft that changed, then `descript check`.
 *
 * It refuses to start from a draft that is not a legal cut of the transcript as it stands
 * (--force overrides): the patch is only as good as the pairing it starts from.
 *
 * --dry-run prints the changes and how many differences there are, and writes nothing.
 * Exit code 0 when the files are in step afterwards (or already were), 1 when a draft is not
 * a legal cut after the patch, 2 when it could not look. A dry run exits as the patch would:
 * 0 with differences to patch, 1 when the patch would be refused.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { commandFlags } from "./flags.js";
import { resolveProjectId } from "./shared.js";
import { createBackup } from "../lib/transport/fetch.js";
import { openEpisode } from "./open-episode.js";
import { sequenceMarkdown } from "../lib/episode/sequence-markdown.js";
import { syncText, type SyncResult } from "../lib/episode/sync-text.js";
import { writeSequenceSyncMarker } from "../lib/sequence-sync-marker.js";
import { legalCutFiles } from "../lib/episode/legal-cut.js";

const legal = legalCutFiles;

const clip = (s: string, n = 150) => (s.length <= n ? s : `${s.slice(0, n / 2)} […] ${s.slice(-n / 2)}`);

/** What becomes of a worked-out patch: whether to write it, the exit code, and what to say.
 *  `differences`: places the files and the sequence differ now. `left`: places they still would
 *  after the patch. `broken`: drafts the patch would leave not a clean cut, and the checker's line.
 *  Knows nothing of files; a dry run's exit is the real run's. */
export function syncVerdict(
  patch: { differences: number; left: number; broken: { draft: string; line: string }[] },
  { dryRun, force }: { dryRun: boolean; force: boolean },
): { write: boolean; exit: 0 | 1; refusals: string[]; note?: string } {
  const bad = patch.left > 0 || patch.broken.length > 0;
  const refused = bad && !force;
  const refusals = !refused ? [] : [
    ...(patch.left > 0 ? [`The patched transcript would still differ from the sequence in ${patch.left} place(s) (a bug: report it).`] : []),
    ...patch.broken.map((b) => `${b.draft} would not be a clean cut after the patch:\n  ${b.line}`),
    `Nothing written. ${dryRun ? "" : "--dry-run shows the patch; "}--force writes it anyway.`,
  ];
  const note = dryRun ? `--dry-run: nothing written. ${patch.differences} difference(s) between the files and the sequence${refused ? "; the patch would be refused" : ", which the patch takes in"}.` : undefined;
  return { write: !dryRun && !refused, exit: bad ? 1 : 0, refusals, ...(note ? { note } : {}) };
}

async function main() {
  const { positional, options } = commandFlags({ booleans: ["dry-run", "force"] });
  const dryRun = "dry-run" in options;
  const force = "force" in options;

  const ptr = openEpisode(positional[0]);
  const rel = (p: string) => path.relative(ptr.episodeDir, p) || p;
  if (!ptr.sequenceTranscript) {
    console.error(`${ptr.dataToml}: no [descript.sequence] transcript to sync`);
    process.exit(2);
  }
  const transcriptPath = ptr.sequenceTranscript;
  // only drafts cut from the sequence's own transcript move with it
  const drafts = ptr.compositions.filter((c) => c.transcript === transcriptPath);
  for (const p of [transcriptPath, ...drafts.map((d) => d.draft)]) {
    if (!fs.existsSync(p)) {
      console.error(`No such file (named in ${ptr.dataToml}): ${p}`);
      process.exit(2);
    }
  }

  console.log(`Episode: ${ptr.dataToml}`);
  const { jwt, projectId } = await resolveProjectId(ptr.projectId);
  const { doc, project: info } = await createBackup(jwt, projectId, {});
  console.log(`Project: "${info.name}"`);
  const seqMd = sequenceMarkdown(doc, ptr.sequenceName, {});
  const oldTranscript = fs.readFileSync(transcriptPath, "utf8");

  const first = syncText(oldTranscript, seqMd);
  if (first.differences === 0 && first.breaks === 0) {
    console.log(`\nIn step already: the sequence's text is ${rel(transcriptPath)}, word for word and break for break.`);
    return;
  }

  // the pairing this starts from
  for (const d of drafts) {
    const v = legal(d.draft, transcriptPath);
    if (!v.ok) {
      console.log(`\n${rel(d.draft)} is not a clean cut of ${rel(transcriptPath)} as it stands:\n  ${v.line}`);
      if (!force) {
        console.error(`Fix the draft first (\`descript check --offline\` lists what is wrong), or pass --force to patch anyway.`);
        process.exit(2);
      }
    }
  }

  const results = new Map<string, SyncResult>(drafts.map((d) => [d.draft, syncText(oldTranscript, seqMd, fs.readFileSync(d.draft, "utf8"))]));

  console.log(`\n${rel(transcriptPath)}: ${first.differences} place(s) where the sequence's words differ, ${first.breaks} paragraph break(s) added or removed, ${first.transcriptChanges.length} stretch(es) of lines swapped`);
  for (const c of first.transcriptChanges) {
    console.log(`  line ${c.from}${c.to > c.from ? `-${c.to}` : ""}`);
    for (const l of c.before) console.log(`    - ${clip(l)}`);
    for (const l of c.after) console.log(`    + ${clip(l)}`);
  }
  for (const d of drafts) {
    const r = results.get(d.draft)!;
    console.log(`\n${rel(d.draft)} ("${d.name}"): ${r.draftChanges.length} line(s) re-cut`);
    for (const c of r.draftChanges) {
      console.log(`  line ${c.line}`);
      console.log(`    - ${clip(c.before)}`);
      for (const l of c.after) console.log(`    + ${clip(l)}`);
    }
    const notes: [string, typeof r.edges][] = [
      ["new words at the edge of a kept piece (not taken in: grow the cut if you want them)", r.edges],
      ["pieces that could not be placed, near a change (left alone)", r.unplaced],
      ["pieces taken out: their words are no longer in the sequence", r.gone],
    ];
    for (const [title, list] of notes) {
      if (!list.length) continue;
      console.log(`  ${list.length} ${title}:`);
      for (const n of list) console.log(`    line ${n.line} ${JSON.stringify(clip(n.piece, 70))} — ${n.note}`);
    }
  }

  const after = syncText(first.transcript, seqMd);
  const left = after.differences + after.breaks;
  // Judge the result before anything is written: a patched draft that is not a clean cut of
  // the patched transcript must not replace one that was (the files on disk are the only copy).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "descript-sync-"));
  const tmpTranscript = path.join(tmp, "transcript.md");
  fs.writeFileSync(tmpTranscript, first.transcript);
  const verdicts = new Map<string, { ok: boolean; line: string }>();
  drafts.forEach((d, i) => {
    const f = path.join(tmp, `draft-${i}.md`);
    fs.writeFileSync(f, results.get(d.draft)!.draft!);
    verdicts.set(d.draft, legal(f, tmpTranscript));
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  const broken = drafts.filter((d) => !verdicts.get(d.draft)!.ok);
  const v = syncVerdict(
    { differences: first.differences + first.breaks, left, broken: broken.map((d) => ({ draft: rel(d.draft), line: verdicts.get(d.draft)!.line })) },
    { dryRun, force },
  );
  for (const line of v.refusals) console.error(`\n${line}`);
  if (v.note) console.log(`\n${v.note}`);
  if (!v.write) process.exit(v.exit);

  fs.writeFileSync(transcriptPath, first.transcript);
  writeSequenceSyncMarker(transcriptPath, first.transcript, { project: projectId, projectName: info.name, op: "sync" });
  for (const d of drafts) {
    const r = results.get(d.draft)!;
    if (r.draftChanges.length) fs.writeFileSync(d.draft, r.draft!);
  }
  console.log(`\nWritten. ${rel(transcriptPath)} against the sequence: ${left === 0 ? "word for word and break for break" : `${left} difference(s) LEFT (a bug: report it)`}`);
  for (const d of drafts) {
    console.log(`${rel(d.draft)}: ${verdicts.get(d.draft)!.line.split(" — ")[0]}`);
    const changed = results.get(d.draft)!.draftChanges.length > 0;
    if (changed) console.log(`  its composition is still the old cut until the change is applied to it`);
  }
  process.exit(v.exit);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exit(2);
  });
}
