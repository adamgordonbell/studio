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
 *   2. draft legal              every kept piece of the draft is a cut of the transcript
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

import { labelsNeedPython } from "./ensure-labels.js";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { parseArgs, resolveProjectId } from "./shared.js";
import { createBackup } from "../lib/transport/fetch.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { namedSequence, sequenceTranscriptDrift } from "../lib/episode/sequence-check.js";
import { allRules, runLint } from "../lib/lint/index.js";
import { draftWarnings } from "../lib/build/validate-draft.js";
import { draftPathFor, registerDraft, registerTranscript, transcriptPathFor } from "../lib/build/draft-registry.js";
import { findDataToml, loadEpisodePointers } from "../lib/episode/pointers.js";
import { pullComposition } from "../lib/episode/comp-plays.js";
import { compositionStage, describeStage } from "../lib/episode/stage.js";
import { fetchStageLog } from "../lib/transport/history.js";
import { returnLogState } from "../lib/episode/rollup-version.js";
import { returnGateOn, type GateAction } from "../lib/episode/return-gate.js";

const STUDIO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const cwd = process.env.STUDIO_CWD ?? process.cwd();

type Verdict = "ok" | "fail" | "warn" | "skip";
const MARK: Record<Verdict, string> = { ok: "ok  ", fail: "FAIL", warn: "warn", skip: "skip" };
const rows: { verdict: Verdict; link: string; detail: string; lines: string[] }[] = [];
const states: string[] = [];
const clip = (s: string, n = 140) => (s.length <= n ? s : `${s.slice(0, n / 2)} […] ${s.slice(-n / 2)}`);
const row = (verdict: Verdict, link: string, detail: string, lines: string[] = []) => rows.push({ verdict, link, detail, lines });

/** episode-format's legal check on one draft: [legal verdict, out-of-place verdict]. */
function draftChecks(draft: string, transcript: string, rel: (p: string) => string): void {
  const name = `${rel(draft)} ← ${rel(transcript)}`;
  const r = spawnSync("uv", ["run", "--quiet", "--project", path.join(STUDIO, "episode-format"), "episode-format", "draft", "lint", "--check", "legal", draft, "--anchor", transcript], { encoding: "utf8" });
  if (r.error || r.status === 2 || r.status === null) {
    const why = r.error ? `could not run uv (${r.error.message})` : (r.stderr || r.stdout).trim().split("\n").pop() ?? "";
    row("skip", "draft legal", `${name}: ${why}`);
    row("skip", "draft in place", name);
    return;
  }
  const out = r.stdout.split("\n");
  // a section runs from its heading to the next blank line
  const section = (start: RegExp) => {
    const i = out.findIndex((l) => start.test(l));
    if (i === -1) return [];
    const end = out.findIndex((l, k) => k > i && l.trim() === "");
    return out.slice(i + 1, end === -1 ? undefined : end).filter((l) => l.startsWith("  "));
  };
  if (r.status === 0) {
    row("ok", "draft legal", `${name}: ${/all (\d+) kept lines/.exec(r.stdout)?.[1] ?? "all"} lines`);
  } else {
    const bad = out.filter((l) => /^ILLEGAL/.test(l.trim()));
    row("fail", "draft legal", `${name}: ${bad.map((l) => l.trim().split(" in ")[0]).join("; ")}`, [...section(/^ILLEGAL — .*not byte-derivable/), ...section(/^ILLEGAL — .*out of recording order/)]);
  }
  const misplaced = section(/piece\(s\) out of place/);
  if (misplaced.length) row("fail", "draft in place", `${name}: ${misplaced.length} piece(s) the transcript does not have at that spot`, misplaced);
  else row("ok", "draft in place", name);
  // a warning, never a failure: lines struck out whole are not built (draftWarnings)
  const struck = draftWarnings(fs.readFileSync(draft, "utf8"));
  if (struck.length) {
    row("warn", "draft struck lines", `${rel(draft)}: ${struck.length} line(s) struck out whole, not built; if struck to track narration, \`studio draft unstrike ${rel(draft)}\` takes the marks out`, struck.map((w) => `  line ${w.line}: ${w.excerpt}`));
  }
}

async function main() {
  const { positional, options } = parseArgs(process.argv.slice(2), []);
  const offline = options.offline === "true";

  let ptr;
  try {
    ptr = loadEpisodePointers(findDataToml(positional[0], cwd));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  const rel = (p: string) => path.relative(ptr.episodeDir, p) || p;
  console.log(`Episode: ${ptr.dataToml}`);
  console.log(`Project: ${ptr.projectId}`);

  const missing = [ptr.sequenceTranscript, ...ptr.compositions.flatMap((c) => [c.draft, c.transcript])].filter((p): p is string => !!p && !fs.existsSync(p));
  if (missing.length) {
    console.error(`\nFiles named in data.toml that do not exist:\n${[...new Set(missing)].map((p) => `  ${p}`).join("\n")}`);
    process.exit(2);
  }

  // ── on Descript: the sequence and the compositions ──
  const seqLink = "sequence = transcript";
  const compLink = (name: string) => `composition = draft (${name})`;
  let gateRow: () => void = () => {};
  let labelsRow: () => void = () => row("skip", "labels current", "--offline");
  let seqRow: () => void = () => row("skip", seqLink, offline ? "--offline" : "no [descript.sequence] transcript in data.toml");
  const compRows = new Map<string, () => void>(ptr.compositions.map((c) => [c.name, () => row("skip", compLink(c.name), "--offline")]));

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
    const whole = resolveProject(structuredClone(doc));
    let named: ReturnType<typeof namedSequence> | undefined;
    let notNamed = "";
    try {
      named = namedSequence(whole, ptr.sequenceName);
    } catch (e) {
      notNamed = (e as Error).message;
    }
    const label = named?.label;
    const moved: string[] = [];
    if (ptr.sequenceTranscript) {
      if (label === undefined) {
        seqRow = () => row("fail", seqLink, notNamed);
      } else {
        const was = transcriptPathFor(projectId, label);
        if (was && was !== ptr.sequenceTranscript) moved.push(`sequence "${label}": registry had ${was}`);
        registerTranscript(projectId, label, ptr.sequenceTranscript);
      }
    }
    const compNames = new Set((doc.compositions ?? []).map((c) => c.name ?? "?"));
    const log = await fetchStageLog(jwt, projectId);
    // the return gate's verdict, as an applying command would reach it (nothing is written here)
    // about the named sequence: over twins, the project within it (the other twin's text is not this episode's)
    const gate = returnGateOn(named?.scope ? resolveProject(structuredClone(doc), { scope: named.scope }) : whole, returnLogState(log.commits, { partial: log.partial }), { full: options.full === "true" });
    const GATE_ROW: Record<GateAction, Verdict> = { proceed: "ok", notice: "warn", reset: "warn", stop: "fail", alarm: "fail" };
    const [gateHead, ...gateLines] = gate.verdict.message.split("\n");
    const gateDetail =
      gate.verdict.action === "proceed" ? (gate.comparison === "skipped" ? "no app or server change to the tracks or sequence since our last commit (not compared; --full compares)" : "the stored sequence text is our roll-up")
      : gate.verdict.action === "reset" ? `${gateHead} The next command that applies changes does this first.`
      : gateHead;
    gateRow = () => row(GATE_ROW[gate.verdict.action], "return gate", gateDetail, gateLines);
    // the tracks' labels (word edges, silences): what build places cuts by and what the audio
    // lints and label-reading fixes judge with. Missing or made from older words, they are wrong quietly.
    {
      const scoped = named?.scope ? resolveProject(structuredClone(doc), { scope: named.scope }) : whole;
      const stale = labelsNeedPython(scoped, { projectId });
      const all = scoped.tracks.length;
      labelsRow = () =>
        stale.length
          ? row("fail", "labels current", `${stale.map((n) => `"${n}"`).join(", ")}: no labels, or labels made from older words. \`descript label ${projectId.slice(0, 8)}\` makes them`)
          : row("ok", "labels current", `${all} track(s)`);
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

    if (ptr.sequenceTranscript && label !== undefined) {
      // the named sequence alone, against data.toml's file (not whatever the registry holds for others)
      const { issues, skipped: not } = sequenceTranscriptDrift(doc, ptr.sequenceName, ptr.sequenceTranscript, projectId);
      const name = `"${label}" ↔ ${rel(ptr.sequenceTranscript)}`;
      seqRow = () =>
        not ? row("skip", seqLink, `${name}: rule could not run (needs ${not.join(", ")})`)
        : issues.length ? row("fail", seqLink, `${name}: ${issues.length} difference(s)`, issues.map((i) => `  ${i.message}`))
        : row("ok", seqLink, name);
    }
    const compIssues = result.issuesByRule.get("comp-draft-missing") ?? [];
    const not = result.skipped.get("comp-draft-missing");
    // Which side moved, and so which command puts it right? The stage says: a composition
    // nothing has touched since its build cannot be the one that changed.
    const fixFor = (comp: string): string =>
      compositionStage(log.commits, comp, { partial: log.partial }).state === "rebuildable"
        ? `The composition has not been edited since it was built, so the draft was: \`descript build --replace\` applies it (a \`pull\` would undo the draft edit)`
        : `If the draft was edited, \`descript apply\` puts it into the composition in place. If the composition was edited, \`descript pull\` makes the draft follow it`;
    for (const c of ptr.compositions) {
      const name = `"${c.name}" ↔ ${rel(c.draft)}`;
      const mine = compIssues.filter((i) => (i.data as { compName?: string } | undefined)?.compName === c.name);
      compRows.set(c.name, () =>
        !compNames.has(c.name) ? row("fail", compLink(c.name), `no composition "${c.name}" in the project (it has: ${[...compNames].map((n) => JSON.stringify(n)).join(", ")})`)
        : not ? row("skip", compLink(c.name), `${name}: rule could not run (needs ${not.join(", ")})`)
        : mine.length ? row("fail", compLink(c.name), `${name}: ${mine.length} place(s) where the draft has words the composition does not play. ${fixFor(c.name)}`, mine.map((i) => `  ${i.message}`))
        : row("ok", compLink(c.name), name));
      // Not a link, a stage: may this composition still be rebuilt from its draft, or is it
      // the source now? Read from the project's commit log (lib/episode/stage.ts). Printed
      // under the links, never a failure.
      if (compNames.has(c.name)) states.push(describeStage(c.name, compositionStage(log.commits, c.name, { partial: log.partial })));
      // The other half: words the composition plays that the draft does not have. The lint
      // rule above leaves those out (it was written to catch lost speech, when nothing could
      // carry extra words back to a draft). `descript pull` now can, so the link is held to
      // "a pull would change nothing". This is what shows a clip that grew past its line,
      // and the short words a build plays through instead of cutting (its [BRIDGE] words).
      if (compNames.has(c.name) && !not) {
        const transcriptPath = c.transcript ?? ptr.sequenceTranscript;
        if (!transcriptPath || !fs.existsSync(transcriptPath) || !fs.existsSync(c.draft)) continue;
        if (ptr.sequenceTranscript && transcriptPath !== ptr.sequenceTranscript) {
          // A draft cut from some other file cannot be compared with what the sequence plays:
          // the comparison reads the composition's words out of the sequence's transcript.
          compRows.set(c.name, () => row("skip", compLink(c.name), `${name}: the draft is cut from ${rel(transcriptPath)}, not the sequence's transcript (${rel(ptr.sequenceTranscript!)}), so extra words the composition plays cannot be checked. Point its \`transcript\` at the sequence's.`));
          continue;
        }
        try {
          const pulled = pullComposition(doc, ptr.sequenceName, c.name, fs.readFileSync(transcriptPath, "utf8"), fs.readFileSync(c.draft, "utf8"));
          if (pulled.changes.length) {
            const lines = pulled.changes.flatMap((ch) => [`  line ${ch.line}`, `    draft: ${clip(ch.before)}`, ...ch.after.map((l) => `    plays: ${clip(l)}`)]);
const fix = fixFor(c.name);
            // every differing line, both ways round: words only the draft has, and words only the composition plays
            compRows.set(c.name, () => row("fail", compLink(c.name), `${name}: ${pulled.changes.length} line(s) where the draft and the composition differ (\`descript pull --dry-run\` shows them). ${fix}`, lines));
          }
        } catch {
          // the transcript is not the sequence's text: the first link reports that, and this one cannot be judged until it holds
          if (!mine.length) compRows.set(c.name, () => row("skip", compLink(c.name), `${name}: draft words are all played; extra words not checked until sequence = transcript holds`));
        }
      }
    }
  }

  // ── report, in the order the work flows ──
  gateRow();
  labelsRow();
  seqRow();
  for (const c of ptr.compositions) {
    draftChecks(c.draft, c.transcript, rel);
    compRows.get(c.name)!();
  }
  if (ptr.compositions.length === 0) console.log("\n(no [[descript.composition]] in data.toml: nothing to hold a draft to)");

  console.log("");
  const SHOW = 12;
  for (const r of rows) {
    console.log(`${MARK[r.verdict]}  ${r.link.padEnd(30)}  ${r.detail}`);
    for (const l of r.lines.slice(0, SHOW)) console.log(`        ${l.trim()}`);
    if (r.lines.length > SHOW) console.log(`        … and ${r.lines.length - SHOW} more`);
  }
  const fails = rows.filter((r) => r.verdict === "fail").length;
  const skips = rows.filter((r) => r.verdict === "skip").length;
  console.log(`\n${fails ? `${fails} link(s) broken` : "Every link checked holds"}${skips ? `; ${skips} not checked` : ""}.`);
  for (const st of states) console.log(`state  ${st}`);
  // A link that was not checked is not a link that holds: only --offline, which asks for the
  // skips, may pass with them.
  process.exit(fails ? 1 : skips && !offline ? 3 : 0);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(2);
});
