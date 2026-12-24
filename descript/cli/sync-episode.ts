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
 *   each transcript  touched lines are swapped for the sequence's own; the rest is untouched
 *                    (a bare one is written bare, lib/episode/sources.ts)
 *   each draft       a kept piece the change falls inside is re-cut over the same stretch of
 *                    the new text; every other piece is untouched
 *
 * So does the record of each composition last in step (lib/episode/step-record.ts).
 *
 * It then prints what it could not decide: words that appeared at the very edge of a kept
 * piece (should the cut grow?), and pieces it could not place. Nothing here edits Descript.
 * The composition may still be the old cut: `descript check` says so, and names the command that
 * puts each one right (`pull` or `apply`; `build --replace` only for one not edited since its build).
 *
 * It refuses to start from a draft that is not a legal cut of the transcript as it stands
 * (--force overrides): the patch is only as good as the pairing it starts from.
 *
 * --dry-run prints the changes and how many differences there are, and writes nothing.
 * Exit code 0 when the files are in step afterwards (or already were), 1 when a draft is not
 * a legal cut after the patch, 2 when it could not look. A dry run exits as the patch would:
 * 0 with differences to patch, 1 when the patch would be refused.
 */

import { adviceFrom } from "../lib/command-line.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { commandFlags } from "./flags.js";
import { resolveProjectId } from "./shared.js";
import { createBackup } from "../lib/transport/fetch.js";
import { openEpisode } from "./open-episode.js";
import { readRecord, writeRecord } from "../lib/episode/step-record.js";
import { cutFromSources } from "../lib/episode/pointers.js";
import { mapTranscripts } from "../lib/episode/sources.js";
import { sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import { sourceDrift, syncSource } from "../lib/episode/chain-check.js";
import { pullComposition, saidApart } from "../lib/episode/comp-plays.js";
import { writeSequenceSyncMarker } from "../lib/sequence-sync-marker.js";
import { legalCut } from "../lib/episode/legal-cut.js";
import { EXIT, runMain } from "./exit.js";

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

export async function main() {
  const { positional, options } = commandFlags("sync", { booleans: ["dry-run", "force"] });
  const dryRun = "dry-run" in options;
  const force = "force" in options;

  const ptr = openEpisode(positional[0]);
  const rel = (p: string) => path.relative(ptr.episodeDir, p) || p;
  const named = ptr.sources, say = adviceFrom("sync");
  if (named.some((s) => !s.transcript)) {
    console.error(`${ptr.dataToml}: no [descript.sequence] transcript to sync`);
    process.exit(EXIT.error);
  }
  // only drafts cut from the sequences' own transcripts move with them
  const drafts = ptr.compositions.filter((c) => cutFromSources(ptr, c));
  for (const p of [...named.map((s) => s.transcript ?? ""), ...drafts.map((d) => d.draft)]) {
    if (!fs.existsSync(p)) {
      console.error(`No such file (named in ${ptr.dataToml}): ${p}`);
      process.exit(EXIT.error);
    }
  }
  const before = mapTranscripts(ptr.sources, (t) => fs.readFileSync(t ?? "", "utf8"));

  console.log(`Episode: ${ptr.dataToml}`);
  const { jwt, projectId } = await resolveProjectId(ptr.projectId);
  const { doc, project: info } = await createBackup(jwt, projectId, {});
  console.log(`Project: "${info.name}"`);
  const seqMds = before.map((s) => sourceMarkdown(doc, s));

  // each source against its own sequence, one after the other: a draft takes every one's changes
  let sources = before;
  // and so does the record of each composition last in step (lib/episode/step-record.ts)
  const records = drafts.flatMap(({ name }) => { const text = readRecord(ptr, name); return text === undefined ? [] : [{ name, text }]; });
  let texts = [...drafts.map((d) => fs.readFileSync(d.draft, "utf8")), ...records.map((r) => r.text)];
  const original = [...texts];
  const steps = named.map((_, i) => {
    const r = syncSource(sources, sources[i], seqMds[i], texts);
    ({ sources } = r);
    texts = r.cut.map((c) => c.draft);
    return { path: named[i].transcript ?? "", ...r };
  });
  const moved = steps.filter((s) => s.own.differences > 0 || s.own.breaks > 0);
  const files = named.map((s) => rel(s.transcript ?? ""));
  if (moved.length === 0) {
    console.log(`\nIn step already: ${files.length === 1 ? `the sequence's text is ${files[0]}` : `each sequence's text is its transcript (${files.join(", ")})`}, word for word and break for break.`);
    return;
  }

  // Lines heard from a clip of no source (a voice's patch) are on no transcript. Known only while the
  // transcripts are the sequences' text, which after the patch they are.
  const said = await Promise.all(drafts.map(async (d, i) => {
    try {
      return saidApart(await pullComposition(doc, sources, d.name, texts[i]));
    } catch {
      return []; // the project has no such composition (yet)
    }
  }));

  // the pairing this starts from
  drafts.forEach((d, i) => {
    const v = legalCut(original[i], before, said[i]);
    if (v.ok) return;
    console.log(`\n${rel(d.draft)} is not a clean cut of ${files.join(" and ")} as it stands:\n  ${v.line}`);
    if (!force) {
      console.error(`Nothing written. Fix the draft first (${say("check", ptr.episodeDir, { flags: { offline: true } })} lists what is wrong), or pass --force to patch anyway.`);
      process.exit(EXIT.error);
    }
  });

  for (const { path: p, own, cut } of moved) {
    console.log(`\n${rel(p)}: ${own.differences} place(s) where the sequence's words differ, ${own.breaks} paragraph break(s) added or removed, ${own.transcriptChanges.length} stretch(es) of lines swapped`);
    for (const c of own.transcriptChanges) {
      console.log(`  line ${c.from}${c.to > c.from ? `-${c.to}` : ""}`);
      for (const l of c.before) console.log(`    - ${clip(l)}`);
      for (const l of c.after) console.log(`    + ${clip(l)}`);
    }
    cut.slice(0, drafts.length).forEach((r, i) => {
      const d = drafts[i];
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
    });
  }

  const left = sources.reduce((n, s, i) => {
    const after = sourceDrift(s, seqMds[i]);
    return n + after.differences + after.breaks;
  }, 0);
  // Judge the result before anything is written: a patched draft that is not a clean cut of
  // the patched transcripts must not replace one that was (the files on disk are the only copy).
  const judged = drafts.map((d, i) => ({ d, text: texts[i], changed: texts[i] !== original[i], verdict: legalCut(texts[i], sources, said[i]) }));
  const broken = judged.filter((j) => !j.verdict.ok);
  const v = syncVerdict(
    { differences: moved.reduce((n, { own }) => n + own.differences + own.breaks, 0), left, broken: broken.map(({ d, verdict }) => ({ draft: rel(d.draft), line: verdict.line })) },
    { dryRun, force },
  );
  for (const line of v.refusals) console.error(`\n${line}`);
  if (v.note) console.log(`\n${v.note}`);
  if (!v.write) process.exit(v.exit);

  for (const { path: p, own } of moved) {
    fs.writeFileSync(p, own.transcript);
    writeSequenceSyncMarker(p, own.transcript, { project: projectId, projectName: info.name, op: "sync" });
  }
  for (const { d, text, changed } of judged) if (changed) fs.writeFileSync(d.draft, text);
  records.forEach(({ name }, i) => writeRecord(ptr, name, texts[drafts.length + i]));
  console.log(`\nWritten. ${moved.map((m) => rel(m.path)).join(", ")} against the sequence: ${left === 0 ? "word for word and break for break" : `${left} difference(s) LEFT (a bug: report it)`}`);
  for (const { d, changed, verdict } of judged) {
    console.log(`${rel(d.draft)}: ${verdict.line.split(" — ")[0]}`);
    if (changed) console.log(`  its composition is still the old cut until the change is applied to it`);
  }
  const { length: recut } = judged.filter((j) => j.changed);
  console.log(`\nWritten: ${moved.length} transcript(s), ${recut} draft(s) re-cut${broken.length ? `; ${broken.length} not a clean cut (--force)` : ""}${left ? `; ${left} difference(s) LEFT` : ""}. ${say("check", ptr.episodeDir)} says whether a composition is still the old cut, and what to run.`);
  process.exit(v.exit);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
