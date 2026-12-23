/**
 * check-episode.ts — Do an episode's files and its Descript project still agree?
 *
 * Usage:
 *   descript check [<episode folder> | <data.toml> | <episode number>] [--offline]
 *
 * With no argument: the nearest data.toml at or above where the command was typed.
 * An episode number is read as $FST_CHAIN_DIR/<number>/data.toml.
 *
 * The episode's data.toml names the links in a `[descript]` table (lib/episode/pointers.ts
 * has the format): the project, the sequence's transcript file, and each composition's
 * draft file. This holds each link to its rule, in the order the work flows:
 *
 *   1. sequence = transcript    the sequence's text is the transcript file, word for word
 *                               (lint seq-transcript-drift)
 *                               (each sequence, when data.toml lists several: the narration's
 *                               is its own row)
 *   2. draft legal              every kept piece of the draft is a cut of the transcript; with a
 *                               narration recording, its bare paragraphs of the narration's
 *                               ("narration legal"). A line heard from a clip of no named
 *                               sequence is on no transcript, and is listed instead of failed
 *   3. draft in place           each piece sits near its neighbours, under its speaker
 *                               (both from `episode-format draft lint --check legal`)
 *   0b. labels current         each track's labels exist and were made from its current words
 *   0. return gate              the stored sequence text is our roll-up of the tracks, or
 *                               the log says why not (lib/episode/return-gate.ts; --full
 *                               compares even when the log says only we touched it)
 *   4. composition = draft      the composition plays every word the draft keeps
 *                               (lint comp-draft-missing), and nothing the draft does
 *                               not have (`descript pull` would change nothing; fillers
 *                               cut from the composition are allowed)
 *
 * Every link compares text with text, never audio. A clip plays everything in its span, so a
 * word the roll-up leaves out of the text (a backchannel in the other speaker's turn, listed by
 * lint seq-solo-word-dropped; docs/app-rollup.md) can play though no layer shows it, and check
 * still passes: that is expected.
 *
 * Read-only on Descript. It does record the data.toml pairings in this machine's draft
 * registry (.draft-manifests/), which is where `descript lint` looks them up: data.toml is
 * the source, the registry a copy. --offline runs only the two file checks (2 and 3).
 *
 * Exit code 0 when every link holds, 1 when one does not, 2 when it could not look, 3 when
 * nothing failed but a link could not be checked (a skip is not a pass; --offline is exempt).
 */

import { findingText } from "../lib/lint/finding-time.js";
import { compositionOf } from "../lib/lint/subject.js";
import { labelsNeedPython } from "./ensure-labels.js";
import fs from "node:fs";
import path from "node:path";

import { commandFlags } from "./flags.js";
import { resolveProjectId } from "./shared.js";
import { createBackup } from "../lib/transport/fetch.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { namedSequence, sequenceTranscriptDrift } from "../lib/episode/sequence-check.js";
import { allRules, runLint } from "../lib/lint/index.js";
import { draftWarnings } from "../lib/build/validate-draft.js";
import { draftPathFor, registerDraft, registerTranscript, transcriptPathFor } from "../lib/build/draft-registry.js";
import { openEpisode } from "./open-episode.js";
import { legalRuns, outOfPlace, reportSection } from "../lib/episode/legal-cut.js";
import { pullComposition, saidApart, sourceTexts } from "../lib/episode/comp-plays.js";
import { cutFromSources, type CompositionPointer } from "../lib/episode/pointers.js";
import { allSources, interviewOnly, type SourceRole, type Sources } from "../lib/episode/sources.js";
import { unpinnedRepeats } from "../lib/episode/pin-repeats.js";
import { readTape } from "../lib/episode/tape.js";
import { compositionStage, describeStage } from "../lib/episode/stage.js";
import { fetchStageLog } from "../lib/transport/history.js";
import { returnLogState } from "../lib/episode/rollup-version.js";
import { returnGateOn } from "../lib/episode/return-gate.js";
import { checkExit, compositionLink, compositionRow, formatCheck, gateRow, labelsRow, repeatsRows, row, sequenceLink, sequenceRow, type CheckRow, type CompositionFacts } from "./check-rows.js";
import { mustGet } from "../lib/maps.js";
import { EXIT, runMain } from "./exit.js";

/** episode-format's legal check on one draft: is it a cut of its sources, and is each piece in place.
 *  `said`: its lines that are heard from a clip of no source, which no transcript has. */
function draftChecks(draft: string, against: { sources: Sources<string>; names: Record<SourceRole, string> }, said: readonly number[], rel: (p: string) => string): CheckRow[] {
  const rows: CheckRow[] = [];
  const text = fs.readFileSync(draft, "utf8");
  for (const { role, run: r } of legalRuns(text, against.sources, said)) {
    const legal = role === "narration" ? "narration legal" : "draft legal";
    const name = `${rel(draft)} ← ${against.names[role]}`;
    if (!r.ran) {
      rows.push(row("skip", legal, `${name}: ${r.why.split("\n").pop()}`));
      if (role === "interview") rows.push(row("skip", "draft in place", name));
      continue;
    }
    const section = (heading: RegExp) => reportSection(r.stdout, heading);
    if (r.status === 0) {
      rows.push(row("ok", legal, `${name}: ${/all (\d+) kept lines/.exec(r.stdout)?.[1] ?? "all"} lines`));
    } else {
      const bad = r.stdout.split("\n").filter((l) => /^ILLEGAL/.test(l.trim()));
      rows.push(row("fail", legal, `${name}: ${bad.map((l) => l.trim().split(" in ")[0]).join("; ")}`, [...section(/^ILLEGAL — .*not byte-derivable/), ...section(/^ILLEGAL — .*out of recording order/), ...section(/^ILLEGAL — .*narration line/)]));
    }
    if (role === "narration") continue; // said in any order, with retakes: it has no places
    const misplaced = outOfPlace(r.stdout);
    if (misplaced.length) rows.push(row("fail", "draft in place", `${name}: ${misplaced.length} piece(s) the transcript does not have at that spot`, misplaced));
    else rows.push(row("ok", "draft in place", name));
  }
  // a warning, never a failure: lines struck out whole are not built (draftWarnings)
  const struck = draftWarnings(text);
  if (struck.length) {
    rows.push(row("warn", "draft struck lines", `${rel(draft)}: ${struck.length} line(s) struck out whole, not built; if struck to track narration, \`studio draft unstrike ${rel(draft)}\` takes the marks out`, struck.map((w) => `  line ${w.line}: ${w.excerpt}`)));
  }
  return rows;
}

async function main() {
  const { positional, options } = commandFlags({ booleans: ["offline", "full"] });
  const offline = options.offline === "true";

  const ptr = openEpisode(positional[0]);
  const rel = (p: string) => path.relative(ptr.episodeDir, p) || p;
  console.log(`Episode: ${ptr.dataToml}`);
  console.log(`Project: ${ptr.projectId}`);

  const missing = [...allSources(ptr.sources).map((s) => s.transcript), ...ptr.compositions.flatMap((c) => [c.draft, c.transcript])].filter((p): p is string => !!p && !fs.existsSync(p));
  if (missing.length) {
    console.error(`\nFiles named in data.toml that do not exist:\n${[...new Set(missing)].map((p) => `  ${p}`).join("\n")}`);
    process.exit(EXIT.error);
  }

  // ── on Descript: the sequence and the compositions ──
  let gate: CheckRow | undefined;
  let labels = row("skip", "labels current", "--offline");
  const texts = sourceTexts(ptr);
  const named = allSources(ptr.sources);
  const sequences = named.map((s) => row("skip", sequenceLink(s), offline ? "--offline" : "no [descript.sequence] transcript in data.toml"));
  const said = new Map<string, number[]>(); // each composition's draft lines heard from a clip of no source
  const comps = new Map(ptr.compositions.map((c) => [c.name, row("skip", compositionLink(c.name), "--offline")]));
  const stages: string[] = [];
  const repeats = new Map<string, CheckRow[]>(); // each composition's draft lines said again with no {@t}

  if (!offline) {
    const { jwt, projectId } = await resolveProjectId(ptr.projectId);
    const { doc, project: info } = await createBackup(jwt, projectId, {});
    console.log(`         "${info.name}"`);
    const retired = ptr.retired.find((r) => r.projectId === projectId);
    if (retired) console.log(`   NOTE: data.toml also lists this project as retired${retired.note ? ` (${retired.note})` : ""}`);

    // data.toml → this machine's registry, which is where the lint rules look the files up
    // The sequence data.toml names, picked as `descript sync` picks it (sequence-check.ts). Over
    // sequence twins (lib/sequence-twins.ts) with no name, "the multi-track sequence" is two:
    // that refuses rather than take the first.
    const whole = resolveProject(doc);
    const moved: string[] = [];
    const found = named.map((s, i) => {
      try {
        const n = namedSequence(whole, s.sequence);
        if (s.transcript) {
          const was = transcriptPathFor(projectId, n.label);
          if (was && was !== s.transcript) moved.push(`sequence "${n.label}": registry had ${was}`);
          registerTranscript(projectId, n.label, s.transcript);
        }
        return n;
      } catch (e) {
        if (s.transcript) sequences[i] = row("fail", sequenceLink(s), (e as Error).message);
        return undefined;
      }
    });
    const main = found[0];
    const compNames = new Set((doc.compositions ?? []).map((c) => c.name ?? "?"));
    const log = await fetchStageLog(jwt, projectId);
    // the return gate's verdict, as an applying command would reach it (nothing is written here)
    // about the named sequence: over twins, the project within it (the other twin's text is not this episode's)
    const judged = returnGateOn(main?.scope ? resolveProject(doc, { scope: main.scope }) : whole, returnLogState(log), { full: options.full === "true" });
    gate = gateRow(judged.verdict, judged.comparison !== "skipped");
    // the tracks' labels (word edges, silences): what build places cuts by and what the audio
    // lints and label-reading fixes judge with. Missing or made from older words, they are wrong quietly.
    {
      const scoped = main?.scope ? resolveProject(doc, { scope: main.scope }) : whole;
      const stale = labelsNeedPython(scoped, { projectId });
      labels = labelsRow(stale, scoped.tracks.length, projectId);
    }
    for (const c of ptr.compositions) {
      if (!compNames.has(c.name)) continue;
      const was = draftPathFor(projectId, c.name);
      if (was && was !== c.draft) moved.push(`composition "${c.name}": registry had ${was}`);
      registerDraft(projectId, c.name, c.draft);
    }
    for (const m of moved) console.log(`   registry updated from data.toml — ${m}`);

    const rules = allRules.filter((r) => r.name === "comp-draft-missing");
    const result = runLint(doc, rules, { projectId });

    named.forEach((s, i) => {
      const label = found[i]?.label;
      if (!s.transcript || label === undefined) return;
      // the named sequence alone, against data.toml's file (not whatever the registry holds for others)
      const { issues, skipped: not } = sequenceTranscriptDrift(doc, s.sequence, s.transcript, projectId);
      sequences[i] = sequenceRow(`"${label}" ↔ ${rel(s.transcript)}`, issues.map((x) => findingText(x)), not, sequenceLink(s));
    });
    const compIssues = result.issuesByRule.get("comp-draft-missing") ?? [];
    const not = result.skipped.get("comp-draft-missing");
    // Which side moved, and so which command puts it right? The stage says: a composition
    // nothing has touched since its build cannot be the one that changed.
    const fixFor = (comp: string): string =>
      compositionStage(log, comp).state === "rebuildable"
        ? `The composition has not been edited since it was built, so the draft was: \`descript build --replace\` applies it (a \`pull\` would undo the draft edit)`
        : `If the draft was edited, \`descript apply\` puts it into the composition in place. If the composition was edited, \`descript pull\` makes the draft follow it`;
    for (const c of ptr.compositions) {
      const inDoc = doc.compositions.find((x) => x.name === c.name)?.id ?? null; // null: not built yet, no finding is of it
      const facts: CompositionFacts = {
        comp: c.name,
        draft: rel(c.draft),
        inProject: [...compNames],
        needs: not,
        missing: compIssues.filter((i) => compositionOf(i.subject) === inDoc).map((i) => findingText(i)),
        fix: fixFor(c.name),
      };
      // Not a link, a stage: may this composition still be rebuilt from its draft, or is it
      // the source now? Read from the project's commit log (lib/episode/stage.ts). Printed
      // under the links, never a failure.
      if (compNames.has(c.name)) stages.push(describeStage(c.name, compositionStage(log, c.name)));
      // The other half: words the composition plays that the draft does not have. The lint
      // rule above leaves those out (it was written to catch lost speech, when nothing could
      // carry extra words back to a draft). `descript pull` now can, so the link is held to
      // "a pull would change nothing". This is what shows a clip that grew past its line,
      // and the short words a build plays through instead of cutting (its [BRIDGE] words).
      if (compNames.has(c.name) && !not && texts && fs.existsSync(c.draft)) {
        if (!cutFromSources(ptr, c)) {
          // A draft cut from some other file cannot be compared with what the sequence plays:
          // the comparison reads the composition's words out of the sequence's transcript.
          facts.pull = { cutFrom: rel(c.transcript), notFrom: rel(named[0].transcript ?? "") };
        } else {
          try {
            const pulled = await pullComposition(doc, texts, c.name, fs.readFileSync(c.draft, "utf8"));
            facts.pull = pulled;
            // With the narration a source, the pull compares every line. Without one, bare lines are
            // text to it, and the lint rule's reading of them stands.
            if (texts.narration) facts.missing = [];
            said.set(c.name, saidApart(pulled));
            repeats.set(c.name, repeatsRows(rel(c.draft), ptr.episodeDir, await unpinnedRepeats(readTape(whole, texts), fs.readFileSync(c.draft, "utf8"))));
          } catch {
            // a transcript is not its sequence's text: that link reports it, and this one cannot be judged until it holds
            facts.pull = "transcript differs";
          }
        }
      }
      comps.set(c.name, compositionRow(facts));
    }
  }

  // ── report, in the order the work flows ──
  const names = (role: SourceRole) => named.filter((s) => s.role === role).map((s) => rel(s.transcript ?? "")).join(" + ");
  const against = (c: CompositionPointer) =>
    texts && cutFromSources(ptr, c)
      ? { sources: texts, names: { interview: names("interview"), narration: names("narration") } }
      : { sources: interviewOnly(fs.readFileSync(c.transcript, "utf8")), names: { interview: rel(c.transcript), narration: "" } };
  const rows = [...(gate ? [gate] : []), labels, ...sequences, ...ptr.compositions.flatMap((c) => [...draftChecks(c.draft, against(c), said.get(c.name) ?? [], rel), ...(repeats.get(c.name) ?? []), mustGet(comps, c.name, "row of the composition")])];
  if (ptr.compositions.length === 0) console.log("\n(no [[descript.composition]] in data.toml: nothing to hold a draft to)");
  for (const line of formatCheck(rows, stages)) console.log(line);
  process.exit(checkExit(rows, offline));
}

runMain(main);
