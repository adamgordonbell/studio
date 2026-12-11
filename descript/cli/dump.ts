#!/usr/bin/env tsx
/**
 * dump.ts — Reverse a Descript project back to `> speaker:` markdown. One command, three targets:
 *
 *   descript dump <project> --comp <name>        a COMPOSITION (the edited timeline)
 *   descript dump <project> --sequence [<name>]  a SEQUENCE's combined source transcript
 *                                                (as stored — the `get` half of the
 *                                                clean-into-descript round-trip)
 *   descript dump <project> --track <name>       a single TRACK's source transcript
 *
 * All three resolve speakers through the project's own voiceMap and render via the SAME
 * scriptToMarkdown, so every dump speaks the pipeline's shared `> speaker:` format. The
 * `--sequence` output is what you clean with /transcript-clean and feed to
 * `replace-sequence-transcript`.
 *
 * Usage:
 *   dump [project-id-or-url]                    # interactive picker (composition)
 *   dump [project-id-or-url] --comp <name> [--output draft.md]
 *   dump [project-id-or-url] --sequence [<name>] [--output combined.md]
 *   dump [project-id-or-url] --track <name> [--output track.md]
 *
 *   --strikes                  (composition mode) emit strike-ready markdown — the exact
 *                              non-coalesced segment structure `edit apply-strikes` diffs
 *                              against. Mark cuts with ~~strikethrough~~ ONLY; change no
 *                              other words. See reference/remove-retakes/.
 *   --highlights               report text highlighted in the Descript app (comp
 *                              time, colour, tau, the marked words + context)
 *                              instead of a transcript. Scans every composition
 *                              unless --comp narrows it. Composition-layer only.
 *   --publish                  emit website-publish format (## H2 + `**Name:**`
 *                              labels) instead of the `> speaker:` draft format.
 *   --speakers host:Host,...   display-name map for --publish (default: title-case)
 *   --alignment <path>         (stub) write a word→time alignment JSON for the TOC
 */

import { tauCompStarts } from "../lib/coordinate-clock.js";
import fs from "node:fs";
import { writeSequenceSyncMarker } from "../lib/sequence-sync-marker.js";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  getDescriptJWT,
  createBackup,
  listProjects,
  parseProjectId,
  jwtTimeRemaining,
} from "../lib/descript-api";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { toScript, sequenceToScript, trackToScript } from "../lib/script-convert.js";
import { buildStrikeMarkdown } from "../lib/apply-strikes-edits.js";
import { coalesceScript, flattenInternalParagraphs, scriptToMarkdown, scriptToPublishMarkdown } from "../lib/script.js";
import type { DescriptDocument, ResolvedProject, ResolvedSequence } from "../lib/types.js";

/** Pick a sequence: by name, else the multi-track one, else the first. */
function pickSequence(resolved: ResolvedProject, name?: string): ResolvedSequence {
  const seqs = resolved.sequences;
  const label = sequenceLabel;
  if (name) {
    const byName = seqs.find((s) => label(s).toLowerCase() === name.toLowerCase());
    if (!byName) throw new Error(`no sequence named "${name}" (have: ${seqs.map(label).join(", ")})`);
    return byName;
  }
  return seqs.find((s) => s.tracks.length >= 2) ?? seqs[0];
}

/**
 * Dump a SEQUENCE's combined source transcript, exactly as stored.
 *
 * `dump` reports; it does not derive. This used to roll the sequence up from
 * the tracks first (an in-memory `rebuildSequenceFromTracks`) so the output
 * matched the derivation `replace-sequence-transcript` lifts onto. The cost was
 * that the stored combined alignment — the thing `build` actually matches
 * against and a composition actually reads — could never be seen, so a project
 * whose stored L3 had drifted dumped a clean transcript and looked healthy.
 * That masked a real defect for four days.
 *
 * With `create-project` and every edit path now writing L3 through the one
 * derivation, stored and rebuilt agree, and the honest reading is the useful
 * one. Where they disagree, that IS the finding — `descript lint` is the place
 * to surface it, not a silent fixup inside a read command.
 */
function dumpSequence(
  doc: DescriptDocument,
  seqName: string | undefined,
  opts: { coalesce?: boolean },
): string {
  const resolved = resolveProject(doc);
  const seq = pickSequence(resolved, seqName);
  // Refusing beats emitting a plausible transcript. This output is what gets
  // cleaned and fed back through `replace-sequence-transcript`; if the words are
  // a track roll-up rather than the sequence's own, the round-trip would lift
  // edits onto a base the project does not hold.
  if (seq.wordsAreDerived) {
    throw new Error(
      `sequence ${seq.mediaRef.id.slice(0, 8)}: combined transcript text does not pair with its stored alignment, ` +
        `so a dump would show words rolled up from the tracks rather than what the project holds. ` +
        `This is damage — run \`descript lint\` (rule seq-text-unpairable) and repair before dumping.`,
    );
  }
  const raw = sequenceToScript(seq, resolved.voiceMap);
  const script = flattenInternalParagraphs(opts.coalesce === false ? raw : coalesceScript(raw));
  return scriptToMarkdown(script);
}

/** Dump a single TRACK's source transcript. */
function dumpTrack(doc: DescriptDocument, trackName: string, opts: { coalesce?: boolean }): string {
  const resolved = resolveProject(doc);
  const track = resolved.tracks.find((t) => t.scene.name === trackName || t.mediaRef.id === trackName || t.mediaRef.name === trackName);
  if (!track) throw new Error(`no track "${trackName}" (have: ${resolved.tracks.map((t) => t.scene.name ?? t.mediaRef.id).join(", ")})`);
  const raw = trackToScript(track, resolved.voiceMap);
  const script = flattenInternalParagraphs(opts.coalesce === false ? raw : coalesceScript(raw));
  return scriptToMarkdown(script);
}

// ─── Highlights ──────────────────────────────────────────────────────────────

/**
 * Report the text someone highlighted in the Descript app.
 *
 * Highlights live ONLY at the composition layer, as `text.attributes` character
 * ranges naming a palette entry (`doc.highlighters`) — nothing about them reaches
 * the track or sequence transcripts, so there is no `--sequence`/`--track` form.
 * They are also invisible in the ordinary markdown dump, which is why this is a
 * report rather than a rendering flag: emitting `==marks==` into the draft would
 * put a foreign token into the very files `apply-strikes` and
 * `replace-sequence-transcript` diff against.
 *
 * Times are the tau's START on the composition clock (cumulative
 * `duration / speed` — a sped tau plays short), not the highlighted word's own
 * time; a tau is a paragraph or so, so read it as "look here", not as a cue.
 */
function collectHighlights(
  doc: DescriptDocument,
  compName?: string,
): { comp: string; time: number; colour: string; tauId: string; text: string; context: string }[] {
  const palette = new Map((doc.highlighters ?? []).map((h) => [h.id, h.name]));
  const out: ReturnType<typeof collectHighlights> = [];

  for (const comp of doc.compositions || []) {
    if (compName && comp.name !== compName) continue;
    const taus = comp.timeline?.superTau?.taus || [];
    const starts = tauCompStarts(taus);
    for (const [ti, tau] of taus.entries()) {
      const t = starts[ti];
      for (const a of tau.text?.attributes || []) {
        if (a?.attribute?.name !== "highlight") continue;
        const s = tau.text.string;
        const { location: loc, length: len } = a.range;
        out.push({
          comp: comp.name || "(untitled)",
          time: t,
          colour: palette.get(a.attribute.value) ?? a.attribute.value,
          tauId: tau.id,
          text: s.slice(loc, loc + len),
          // Enough either side to place it by eye; newlines flattened so one
          // highlight is one line of output.
          context: s.slice(Math.max(0, loc - 90), loc + len + 90).replace(/\s+/g, " ").trim(),
        });
      }
    }
  }
  return out;
}

function fmtTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

function renderHighlights(hits: ReturnType<typeof collectHighlights>): string {
  if (hits.length === 0) return "";
  const lines: string[] = [];
  let comp: string | null = null;
  for (const h of hits) {
    if (h.comp !== comp) {
      comp = h.comp;
      lines.push(`\n## ${comp}\n`);
    }
    lines.push(`- **${fmtTime(h.time)}** · ${h.colour} · \`${h.tauId.slice(0, 8)}\``);
    lines.push(`  > ${h.text.replace(/\s+/g, " ").trim()}`);
    lines.push(`  <sub>${h.context}</sub>`);
  }
  return lines.join("\n").trimStart() + "\n";
}

function prompt(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

/**
 * Dump a composition to draft-format markdown.
 *
 * Uses resolveProject + toScript for correct speaker resolution,
 * then converts the Script to markdown.
 */
function dumpComposition(
  doc: DescriptDocument,
  compositionName: string,
  opts: { coalesce?: boolean; publish?: boolean; speakerNames?: Record<string, string> } = {},
): { markdown: string; stats: { tauCount: number; markerCount: number; narrationTaus: number; quoteTaus: number } } {
  const resolved = resolveProject(doc);

  const comp = resolved.compositions.find((c) => c.composition.name === compositionName);
  if (!comp) {
    const names = resolved.compositions.map((c) => c.composition.name).join(", ");
    throw new Error(`Composition "${compositionName}" not found. Available: ${names}`);
  }

  const tauCount = comp.taus.length;
  if (tauCount === 0) {
    throw new Error(`Composition "${compositionName}" has no taus`);
  }

  const rawScript = toScript(comp, resolved.sequences, resolved.voiceMap);
  // Default: coalesce adjacent same-speaker segments so output looks like an
  // authored draft rather than per-tau fragments. Pass --no-coalesce to keep
  // the raw 1-segment-per-tau structure (useful for debugging tau placement).
  const coalesced = opts.coalesce === false ? rawScript : coalesceScript(rawScript);
  // Render each in-tau \n paragraph as its own `> Speaker:` block (blank line
  // between) instead of `> ` continuation lines. Makes paragraph structure
  // visually unambiguous in the dump.
  const script = flattenInternalParagraphs(coalesced);
  const markdown = opts.publish
    ? scriptToPublishMarkdown(script, { speakerNames: opts.speakerNames })
    : scriptToMarkdown(script);

  // Count stats from segments
  let markerCount = 0;
  let narrationTaus = 0;
  let quoteTaus = 0;
  for (const seg of script.segments) {
    if (seg.type === "heading") {
      markerCount++;
    } else if (seg.speaker) {
      quoteTaus++;
    } else {
      narrationTaus++;
    }
  }

  return { markdown, stats: { tauCount, markerCount, narrationTaus, quoteTaus } };
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let input: string | null = null;
  let compName: string | null = null;
  let outputPath: string | null = null;
  let alignmentPath: string | null = null;
  let speakersRaw: string | null = null;
  let seqMode = false;
  let seqName: string | null = null;
  let trackName: string | null = null;
  const force = args.includes("--force");
  const noCoalesce = args.includes("--no-coalesce");
  const publish = args.includes("--publish");
  const strikes = args.includes("--strikes");
  const highlights = args.includes("--highlights");

  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--comp" && args[i + 1]) {
      compName = args[++i];
    } else if (args[i] === "--sequence" || args[i] === "--seq") {
      seqMode = true;
      if (args[i + 1] && !args[i + 1].startsWith("--")) seqName = args[++i]; // optional name
    } else if (args[i] === "--track" && args[i + 1]) {
      trackName = args[++i];
    } else if (args[i] === "--output" && args[i + 1]) {
      outputPath = args[++i];
    } else if (args[i] === "--alignment" && args[i + 1]) {
      alignmentPath = args[++i];
    } else if (args[i] === "--speakers" && args[i + 1]) {
      speakersRaw = args[++i];
    } else if (
      args[i] === "--force" ||
      args[i] === "--no-coalesce" ||
      args[i] === "--publish" ||
      args[i] === "--strikes" ||
      args[i] === "--highlights"
    ) {
      // already handled
    } else if (!args[i].startsWith("--")) {
      positional.push(args[i]);
    }
  }

  // Parse --speakers host:Host,guest:Guest → { host: "Host", guest: "Guest" } (keyed lowercased)
  const speakerNames: Record<string, string> = {};
  if (speakersRaw) {
    for (const pair of speakersRaw.split(",")) {
      const [id, name] = pair.split(":");
      if (id && name) speakerNames[id.trim().toLowerCase()] = name.trim();
    }
  }

  if (alignmentPath) {
    // STUB: word→time alignment export for the heading TOC (generate_toc.py).
    // Needs composition-PLAYBACK times per word (accumulate tau audioSegment
    // durations in timeline order, then distribute each tau's FormattedWord
    // times within its slot) — FormattedWord.startTime is SOURCE-recording time,
    // not playback, so it can't be emitted directly. Until then, derive the TOC
    // with align_episode.py against the exported WAV.
    console.error(
      "--alignment is not implemented yet (needs tau-playback-time accumulation).\n" +
        "For now generate website/data/alignment/<ep>.json via align_episode.py against the WAV.",
    );
    process.exit(2);
  }
  // Support: descript dump <project> <composition> (positional) or --comp <name>
  input = positional[0] || null;
  if (!compName && positional[1]) {
    compName = positional[1];
  }

  // Auth
  console.error("Authenticating...");
  const jwt = getDescriptJWT();
  console.error(`JWT acquired (expires in ${jwtTimeRemaining(jwt)}s)`);

  // Resolve project
  let projectId: string;
  if (input) {
    projectId = parseProjectId(input)!;
    if (!projectId) {
      console.error(`Cannot parse project ID from: ${input}`);
      process.exit(1);
    }
  } else {
    // Interactive picker
    console.error("\nFetching recent projects...\n");
    const projects = await listProjects(jwt, { limit: 10 });
    for (let i = 0; i < projects.length; i++) {
      const p = projects[i];
      console.error(`  ${String(i + 1).padStart(2)}. ${(p.name || "Untitled").substring(0, 50)}`);
    }
    const answer = await prompt("\nPick a project (number): ");
    const idx = parseInt(answer, 10) - 1;
    if (isNaN(idx) || idx < 0 || idx >= projects.length) {
      console.error("Invalid selection.");
      process.exit(1);
    }
    projectId = projects[idx].id;
    console.error(`Selected: "${projects[idx].name}"`);
  }

  // Fetch
  console.error("Fetching project...");
  const backup = await createBackup(jwt, projectId, { force });
  const doc = backup.doc;
  console.error(`Project: "${backup.project.name}"`);

  // --highlights: report marked text instead of dumping a transcript. No
  // composition picker — with no --comp it scans every composition, which is
  // what you want from a report ("where are the marks?").
  if (highlights) {
    const hits = collectHighlights(doc, compName ?? undefined);
    if (hits.length === 0) {
      console.error(`\nNo highlights${compName ? ` in "${compName}"` : ""}.`);
      return;
    }
    const md = renderHighlights(hits);
    if (outputPath) {
      fs.writeFileSync(outputPath, md);
      console.error(`Written: ${outputPath}`);
    } else {
      process.stdout.write(md);
    }
    console.error(`\n${hits.length} highlight${hits.length === 1 ? "" : "s"}`);
    return;
  }

  // --sequence / --track: dump a SOURCE transcript instead of a composition.
  if (seqMode || trackName) {
    const markdown = seqMode
      ? dumpSequence(doc, seqName ?? undefined, { coalesce: !noCoalesce })
      : dumpTrack(doc, trackName!, { coalesce: !noCoalesce });
    if (outputPath) {
      fs.writeFileSync(outputPath, markdown);
      console.error(`Written: ${outputPath}`);
      if (seqMode) {
        const marker = writeSequenceSyncMarker(outputPath, markdown, { project: projectId, projectName: backup.project.name, op: "dump --sequence" });
        if (marker) console.error(`Sync marker: ${marker} (episode_status Phase 5 "push" reads it)`);
      }
    } else {
      process.stdout.write(markdown);
    }
    if (seqMode) console.error(`\nNext: clean it, then  descript replace-sequence-transcript ${input ?? "<project>"} <cleaned.md>`);
    return;
  }

  // Pick composition
  const compositions = doc.compositions || [];
  const withTaus = compositions.filter((c) => (c.timeline?.superTau?.taus?.length || 0) > 0);

  if (!compName) {
    console.error("\nCompositions:");
    for (let i = 0; i < withTaus.length; i++) {
      const c = withTaus[i];
      const tauCount = c.timeline?.superTau?.taus?.length || 0;
      console.error(`  ${String(i + 1).padStart(2)}. ${(c.name || "Untitled").padEnd(30)} (${tauCount} taus)`);
    }
    const answer = await prompt("\nPick a composition (number): ");
    const idx = parseInt(answer, 10) - 1;
    if (isNaN(idx) || idx < 0 || idx >= withTaus.length) {
      console.error("Invalid selection.");
      process.exit(1);
    }
    compName = withTaus[idx].name ?? null;
    console.error(`Selected: "${compName}"`);
  }

  // Dump
  console.error(`\nDumping "${compName}"...`);
  let markdown: string;
  if (strikes) {
    const resolved = resolveProject(doc);
    const r = buildStrikeMarkdown(resolved, { compositionName: compName! });
    markdown = r.markdown;
    console.error(`\nStrike-ready: ${r.stats.taus} taus → ${r.stats.segments} segments, ${r.stats.words} words`);
    console.error(`Mark cuts with ~~strikethrough~~ ONLY — change no other words.`);
    console.error(`Then: descript edit apply-strikes ${input ?? "<project>"} --composition "${compName}" --from <struck.md>`);
  } else {
    const r = dumpComposition(doc, compName!, {
      coalesce: !noCoalesce,
      publish,
      speakerNames,
    });
    markdown = r.markdown;
    const stats = r.stats;
    console.error(`\n${stats.tauCount} taus → ${stats.quoteTaus} quotes, ${stats.narrationTaus} narration, ${stats.markerCount} markers`);
  }

  if (outputPath) {
    fs.writeFileSync(outputPath, markdown);
    console.error(`Written: ${outputPath}`);
  } else {
    process.stdout.write(markdown);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: Error) => {
    console.error(`Fatal: ${err.message}`);
    process.exit(1);
  });
}

export { dumpComposition };
