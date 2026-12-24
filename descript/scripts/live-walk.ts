/**
 * live-walk.ts — one episode taken through every step of its making against REAL Descript, on a
 * sandbox project this makes itself and deletes at the end. The live twin of test/episode-walk.test.ts.
 *
 * Usage:
 *   descript live-walk --source <project id> --draft <draft.md>
 *       [--recordings a.wav,b.wav] [--speakers Adam,Gwyn] [--narration n.wav] [--narrator "Adam narration"]
 *       [--fix "heard=said,…"] [--until <stage>] [--keep] [--log <dir>]
 *   descript live-walk … --from-stage <stage> --project <id> --dir <episode folder>    # go on with a kept one
 *
 * The recordings are copied out of the source project by Descript, by name; that project is only
 * read. Everything else is written to the project the walk makes, and to an episode folder it makes
 * in the temp folder. The stages, what each runs and what it asserts: lib/episode/live-walk.ts.
 *
 * --recordings, --speakers   the interview's recordings, and who speaks on each, in the same order
 * --narration, --narrator    the narration's recording, and the name its voice gets
 * --fix          words the transcription of the narration got wrong; one that is not there is left out
 * --until        stop after this stage. The project is kept, and the command to go on is printed
 * --from-stage   go on from this stage, with the --project and the --dir a kept walk printed
 * --keep         do not delete the project
 * --log          a folder for each stage's output (default: logs/ in the episode folder)
 *
 * The project is deleted whatever happens, a failure and Ctrl-C too, unless --keep or --until is
 * given; and only when its title says "sandbox" and it is not the source.
 *
 * Exit code 0 when every stage held or had nothing to try, 1 when one did not, 2 when the command line could not be read,
 * 3 when the project should have been deleted and was not.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { commandFlags, FlagError, orFlagExit } from "../cli/flags.js";
import { EXIT, runMain } from "../cli/exit.js";
import { api, getDescriptJWT, parseProjectId } from "../lib/descript-api.js";
import { unlabelledSource } from "../lib/episode/sources.js";
import { loadEpisodePointers } from "../lib/episode/pointers.js";
import {
  addInterviewLine, addParagraph, appliedPlan, changePin, checkHolds, clipsPulled, createdProject, dataToml, describePlan, editHeadings, firstToEnd,
  fixWords, handCuts, headingChanges, clipsListed, interviewEdits, lastLines, lineKinds, lineOfOneClip, namesCut, NARRATION, notOurs, offeredTakes, pinTake, removeEnds, restoreEnds, saidAgain,
  STAGES, stagesBetween, timesSaid, TRANSCRIPT, withoutLine, withoutSecrets, wordsOff, type AppliedPlan, type Cut, type Fix, type SaidAgain, type StageName, type WalkStage,
} from "../lib/episode/live-walk.js";
import { onlyPins } from "../lib/episode/three-way.js";
import type { ProjectInfo } from "../lib/types.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");
const NARRATION_SEQUENCE = "Narration";
const IN_STEP = /^In step already:/m;
/** what `apply --apply` ends with when the draft is then in step */
const PLAYS_DRAFT = /^The composition now plays the draft\./m;

const say = (line: string): void => console.log(withoutSecrets(line));
const minutesFor = (stage: StageName): number => STAGES.find((s) => s.name === stage)?.minutes ?? 5;

/** What the walk has to remember between stages, in the episode folder, so that a kept one can go on. */
interface Memory {
  interview?: string;
  /** how many words the build said it plays otherwise than the draft */
  off?: number;
  cut?: Cut;
  /** the draft as each stage that edits it found it */
  before?: Partial<Record<StageName, string>>;
}

interface Walk {
  source: string;
  /** the project the walk made; undefined until it has */
  project?: string;
  dir: string;
  logs: string;
  /** the draft, in the episode folder */
  draft: string;
  recordings: string[];
  speakers: string[];
  narration: string;
  narrator: string;
  fixes: Fix[];
  /** the stage a kept walk goes on from: a run before may have stopped in it */
  resumed?: WalkStage;
  stage: StageName;
  /** when the stage has to be over, epoch ms */
  deadline: number;
}

// ─── running a command ───────────────────────────────────────────────────────

interface Ran {
  command: string;
  code: number | null;
  timedOut: boolean;
  /** both streams, line by line as they came */
  out: string;
  stderr: string;
}

class StageFailed extends Error {
  constructor(message: string, readonly ran?: Ran) {
    super(message);
  }
}

/** There is nothing in this episode for the stage to try. Thrown before it edits anything. */
class StageSkipped extends Error {}

let interrupted: string | undefined;
/** Stop the command that is running; undefined when none is. */
let stopRunning: (() => void) | undefined;

/** Add a line to the stage's log, unless it may hold a credential. */
function writeLog(w: Walk, line: string): void {
  const index = STAGES.findIndex((s) => s.name === w.stage) + 1;
  fs.appendFileSync(path.join(w.logs, `${String(index).padStart(2, "0")}-${w.stage}.log`), line === "" ? "\n" : withoutSecrets(line) && `${line}\n`);
}

/** Say in the stage's log what the walk itself found or chose. */
const note = (w: Walk, text: string): void => writeLog(w, `# ${text}`);

/** Run one command of cli/ to its end or the stage's limit. Its output goes to the stage's log, without
 *  the lines that may hold a credential, and comes back whole. */
async function run(w: Walk, file: string, ...args: string[]): Promise<Ran> {
  if (interrupted && w.stage !== "teardown") throw new StageFailed(`stopped by ${interrupted}`);
  const command = ["npx tsx", `cli/${file}`, ...args.map((a) => (/^[\w./:@-]+$/.test(a) ? a : JSON.stringify(a)))].join(" ");
  const write = (line: string): void => writeLog(w, line);
  write(`$ ${command}`);

  const child = spawn(TSX, [path.join("cli", file), ...args], {
    cwd: ROOT,
    // the walk's own episode is the only one its commands can find (dump and label look for it here)
    env: { ...process.env, FST_CHAIN_DIR: path.dirname(w.dir) },
    detached: true, // a group of its own: a limit stops what it started too, and Ctrl-C reaches us first
    stdio: ["ignore", "pipe", "pipe"],
  });
  const signal = (s: NodeJS.Signals): void => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, s);
    } catch {
      // gone already
    }
  };
  let hardStop: NodeJS.Timeout | undefined;
  const stop = (): void => {
    signal("SIGTERM");
    hardStop ??= setTimeout(() => signal("SIGKILL"), 5000);
  };
  stopRunning = stop;
  let timedOut = false;
  const limit = setTimeout(() => {
    timedOut = true;
    stop();
  }, Math.max(1000, w.deadline - Date.now()));

  const out: string[] = [], stderr: string[] = [];
  const read = (from: NodeJS.ReadableStream, also?: string[]): void => {
    createInterface({ input: from }).on("line", (line) => {
      out.push(line);
      also?.push(line);
      write(line);
    });
  };
  read(child.stdout);
  read(child.stderr, stderr);
  try {
    const code = await new Promise<number | null>((done, failed) => child.on("error", failed).on("close", done));
    write(`(exit ${code ?? "none"}${timedOut ? ", stopped at the time limit" : ""})`);
    write("");
    return { command, code, timedOut, out: `${out.join("\n")}\n`, stderr: `${stderr.join("\n")}\n` };
  } finally {
    clearTimeout(limit);
    clearTimeout(hardStop);
    stopRunning = undefined;
  }
}

/** Fail the stage with what the command said, unless `ok`. */
function expect(ran: Ran, ok: boolean, what: string): void {
  if (interrupted) throw new StageFailed(`stopped by ${interrupted}`, ran);
  if (ran.timedOut) throw new StageFailed("over the stage's time limit", ran);
  if (!ok) throw new StageFailed(`expected ${what} (exit ${ran.code ?? "none"})`, ran);
}

/** Run a command that has to end in exit 0, and to print `line` where one is given. */
async function done(w: Walk, line: RegExp | undefined, file: string, ...args: string[]): Promise<Ran> {
  const ran = await run(w, file, ...args);
  expect(ran, ran.code === 0, "exit 0");
  if (line) expect(ran, line.test(ran.out), `a line like ${line.source}`);
  return ran;
}

const read = (file: string): string => fs.readFileSync(file, "utf8");
const memoryFile = (w: Walk): string => path.join(w.dir, "live-walk.json");
const memory = (w: Walk): Memory => (fs.existsSync(memoryFile(w)) ? (JSON.parse(read(memoryFile(w))) as Memory) : {});
const remember = (w: Walk, more: Memory): void => fs.writeFileSync(memoryFile(w), `${JSON.stringify({ ...memory(w), ...more }, null, 2)}\n`);

function projectOf(w: Walk): string {
  if (!w.project) throw new StageFailed("there is no project yet");
  return w.project;
}

/** `descript check`, but for the labels. */
async function check(w: Walk): Promise<string> {
  const ran = await run(w, "check-episode.ts", w.dir);
  const c = checkHolds(ran);
  expect(ran, c.holds, `every link of check to hold${c.broken.length ? `, not: ${c.broken.join(", ")}` : ""}`);
  return c.labels ? "check holds but for the labels" : "check holds";
}

/** The draft, for a stage that edits it. A stage that is gone on with starts from where it started before:
 *  the draft as it was then, and a composition made to play it. */
async function draftBefore(w: Walk): Promise<string> {
  const { before = {} } = memory(w), was = before[w.stage];
  if (w.stage === w.resumed && was !== undefined) {
    note(w, "a run before began this stage: its edits of the draft are taken back, and applied");
    fs.writeFileSync(w.draft, was);
    // --restore: what the composition was left with is not wanted, whoever's edit it was
    await done(w, undefined, "comp-roundtrip.ts", "apply", w.dir, "--apply", "--restore");
    await done(w, undefined, "pull-draft.ts", w.dir);
  }
  const draft = read(w.draft);
  remember(w, { before: { ...before, [w.stage]: draft } });
  return draft;
}

/** `descript apply --apply`, saved, and what its plan was. No flag for words that go in: the record of the
 *  last time in step tells that they are the draft's. */
async function applyDraft(w: Walk): Promise<{ ran: Ran; plan: AppliedPlan }> {
  const ran = await done(w, PLAYS_DRAFT, "comp-roundtrip.ts", "apply", w.dir, "--apply");
  const plan = appliedPlan(ran.out);
  if (!plan) throw new StageFailed("expected the plan's line (… word(s) deleted · … move(s) · …)", ran);
  note(w, `the plan: ${describePlan(plan)}`);
  return { ran, plan };
}

/** The same, for an edit that is no move: the clips it is not about stay where they are. */
async function applyInPlace(w: Walk): Promise<Ran> {
  const { ran, plan } = await applyDraft(w);
  expect(ran, plan.moves === 0, `a plan that moves no clip, not ${plan.moves} (${describePlan(plan)})`);
  return ran;
}

/** `check` holds and `pull` has nothing to do, so the draft is still byte for byte what it was. */
async function inStep(w: Walk): Promise<string> {
  const held = await check(w);
  await done(w, IN_STEP, "pull-draft.ts", w.dir);
  return held;
}

const describeFound = (f: SaidAgain): string => `"${f.words}"${f.speaker ? `, by ${f.speaker}` : ""}, said ${f.times} times${f.inDraft ? " (the draft has it already)" : ""}`;
const seconds = (times: readonly number[]): string => times.map((t) => t.toFixed(2)).join(", ");

// ─── the stages ──────────────────────────────────────────────────────────────

/** What each stage does. It gives back one fact for its line, and throws when something does not hold. */
const DO: Record<WalkStage, (w: Walk) => Promise<string>> = {
  async create(w) {
    const title = `sandbox - live walk ${new Date().toISOString().slice(0, 16).replace("T", " ")} (safe to delete)`;
    const ran = await run(w, "create-project.ts", title, "--from", w.source, "--speakers", w.speakers.join(","), ...w.recordings);
    // the project first: one that a failed step left behind is ours to delete
    const { id, sequence } = createdProject(ran.out);
    if (id?.toLowerCase() === w.source.toLowerCase()) throw new StageFailed("create named the source project as the one it made", ran);
    w.project = id;
    expect(ran, ran.code === 0, "exit 0");
    expect(ran, id !== undefined && sequence !== undefined, "the new project's id and its sequence's name in the output");
    remember(w, { interview: sequence });
    return `project ${id}, sequence "${sequence}"`;
  },

  async "add-media"(w) {
    const project = projectOf(w);
    const ran = await done(w, /^--- Media added/m, "add-media.ts", project, NARRATION_SEQUENCE, "--from", w.source, "--speakers", w.narrator, w.narration);
    const added = createdProject(ran.out);
    expect(ran, added.id === project && added.sequence === NARRATION_SEQUENCE, `a sequence "${NARRATION_SEQUENCE}" in ${project}`);
    return `sequence "${NARRATION_SEQUENCE}", speaker "${w.narrator}"`;
  },

  "data-toml"(w) {
    const { interview } = memory(w);
    if (!interview) throw new StageFailed("the interview's sequence name is not known: create did not finish");
    const file = path.join(w.dir, "data.toml");
    fs.writeFileSync(file, dataToml({ projectId: projectOf(w), interview, narration: NARRATION_SEQUENCE }));
    const { sources } = loadEpisodePointers(file);
    if (sources.length !== 2 || unlabelledSource(sources)?.sequence !== NARRATION_SEQUENCE) throw new StageFailed(`${file} does not read back as two sequences, "${NARRATION_SEQUENCE}" the unlabelled one`);
    return Promise.resolve(`"${interview}" → ${TRANSCRIPT}, "${NARRATION_SEQUENCE}" → ${NARRATION}`);
  },

  async spread(w) {
    // --no-sync: the episode has no transcripts to carry it into yet
    const ran = await done(w, /^(--- Done \(live edit\) ---|Nothing to change)/m, "edit-project.ts", "spread-crosstalk", projectOf(w), "--no-sync");
    return /^Nothing to change/m.test(ran.out) ? "nothing to spread" : "saved";
  },

  async dump(w) {
    const { interview } = memory(w);
    if (!interview) throw new StageFailed("the interview's sequence name is not known: create did not finish");
    const kinds = [];
    for (const [sequence, file] of [[interview, TRANSCRIPT], [NARRATION_SEQUENCE, NARRATION]]) {
      const to = path.join(w.dir, file);
      const ran = await done(w, undefined, "dump.ts", projectOf(w), "--sequence", sequence, "--output", to);
      const { labelled, bare } = lineKinds(read(to));
      if (file === TRANSCRIPT) expect(ran, labelled > 0 && bare === 0, `${file} all labelled lines, not ${labelled} labelled and ${bare} bare`);
      else expect(ran, bare > 0 && labelled === 0, `${file} all bare lines, not ${bare} bare and ${labelled} labelled`);
      kinds.push(`${file} ${labelled || bare} ${labelled ? "labelled" : "bare"} lines`);
    }
    return kinds.join(", ");
  },

  async "fix-words"(w) {
    const narration = path.join(w.dir, NARRATION);
    const { text, made } = fixWords(read(narration), w.fixes);
    if (made.length) {
      const clean = path.join(w.dir, "narration.clean.md");
      fs.writeFileSync(clean, text);
      await done(w, /Committed to ".*" \(live\)/, "replace-sequence-transcript.ts", projectOf(w), clean, "--seq", NARRATION_SEQUENCE);
    }
    const { interview: sequence } = memory(w);
    if (!sequence) throw new StageFailed("the interview's sequence name is not known: create did not finish");
    const interview = path.join(w.dir, TRANSCRIPT), more = interviewEdits(read(interview), read(w.draft));
    if (more.made.length) {
      const clean = path.join(w.dir, "transcript.clean.md");
      fs.writeFileSync(clean, more.text);
      const put = await done(w, /Committed to ".*" \(live\)/, "replace-sequence-transcript.ts", projectOf(w), clean, "--seq", sequence);
      expect(put, !/NOT MADE/.test(put.out), "every edit of the interview made, none taken back");
    }
    const synced = await done(w, undefined, "sync-episode.ts", w.dir);
    const now = read(narration), nowSaid = read(interview);
    for (const { kind, from, to } of more.made) {
      expect(synced, timesSaid(nowSaid, to) === 1 && timesSaid(nowSaid, from) === 0, `"${to}" in ${TRANSCRIPT} where "${from}" was (${kind})`);
    }
    for (const { from, to } of made) {
      expect(synced, timesSaid(now, to) >= timesSaid(text, to) && timesSaid(now, from) <= timesSaid(text, from), `"${to}" in ${NARRATION} where "${from}" was`);
    }
    const all = [...made, ...more.made];
    return all.length ? all.map((f) => `"${f.from}" is now "${f.to}"`).join(", ") : "none of the words to fix is there";
  },

  async label(w) {
    // Before the build and not in it: a build stops itself after five minutes, and labels made for the
    // first time take longer. --no-imprint: the build does without that pass too.
    const ran = await done(w, undefined, "label-project.ts", projectOf(w), "--no-imprint");
    const labelled = Number(/^Labeled (\d+) track\(s\)/m.exec(ran.out)?.[1]);
    expect(ran, labelled === w.recordings.length + 1, `labels for ${w.recordings.length + 1} tracks`);
    return `${labelled} tracks`;
  },

  async build(w) {
    const speakers = [`narrator:${w.narrator}`, ...w.speakers.map((s) => `${s.toLowerCase()}:${s}`)].join(",");
    const ran = await done(w, /^--- Done \(live edit\) ---/m, "build-project.ts", projectOf(w), "--draft", w.draft, "--speakers", speakers);
    const { compositions } = loadEpisodePointers(path.join(w.dir, "data.toml"));
    expect(ran, compositions.length === 1 && compositions[0].draft === w.draft, "the composition and its draft in data.toml");
    remember(w, { off: wordsOff(ran.out) });
    const placed = /✓ (\d+) placed with audio/.exec(ran.out)?.[1] ?? "?";
    return `composition "${compositions[0].name}", ${placed} quotes placed`;
  },

  async "in-step"(w) {
    // straight after the build: what it said it plays otherwise than the draft is what check fails on
    const { off } = memory(w);
    if (off === undefined) throw new StageFailed("what the build said of its words is not known: run build first");
    const first = await run(w, "check-episode.ts", w.dir), { broken } = checkHolds(first);
    const link = broken.some((l) => l.startsWith("composition = draft"));
    expect(first, link === off > 0 && wordsOff(first.out) === off, off ? `check to fail on the ${off} word(s) the build named` : "the composition to be what the draft says, as the build named no word");
    if (off) expect(first, /^FAIL {2}composition = draft .*`descript pull` puts it right/m.test(first.out), "check to name pull");
    const pulled = await done(w, undefined, "pull-draft.ts", w.dir);
    const held = await check(w);
    await done(w, IN_STEP, "pull-draft.ts", w.dir);
    await done(w, IN_STEP, "comp-roundtrip.ts", "apply", w.dir);
    const lines = /: (\d+) line\(s\) and \d+ heading\(s\) changed to follow/.exec(pulled.out)?.[1] ?? "0";
    return `check failed on ${off} word(s), as the build said; the pull changed ${lines} line(s); ${held}`;
  },

  async "cut-narration"(w) {
    const cut = removeEnds(await draftBefore(w));
    remember(w, { cut });
    fs.writeFileSync(w.draft, cut.draft);
    await applyInPlace(w);
    return `two paragraphs out; ${await check(w)}`;
  },

  async "add-narration"(w) {
    const { cut } = memory(w);
    if (!cut) throw new StageFailed("no paragraphs were taken out: run cut-narration first");
    fs.writeFileSync(w.draft, restoreEnds(await draftBefore(w), cut));
    const dry = await run(w, "comp-roundtrip.ts", "apply", w.dir);
    expect(dry, dry.code === 0 && /^\s*\+ new, line \d+/m.test(dry.out), "the paragraphs planned as new lines");
    const guessed = offeredTakes(dry.out).length;
    await applyInPlace(w);
    return `two paragraphs back, ${guessed} at a place apply had to guess; ${await inStep(w)}`;
  },

  async headings(w) {
    const { draft, reworded, added, removed } = editHeadings(await draftBefore(w));
    note(w, `"${reworded.from}" is now "${reworded.to}"; "${added.text}" added before "${added.before}"; "${removed}" taken out`);
    fs.writeFileSync(w.draft, draft);
    const ran = await applyInPlace(w);
    const changes = headingChanges(ran.out);
    const of = [`heading "${reworded.to}" (line `, `heading "${added.text}" (line `, `heading "${removed}" is in the composition only`];
    expect(ran, changes.length === 3 && of.every((start) => changes.some((c) => c.startsWith(start))), `the plan to list those three headings, and no other of the ${changes.length} it has`);
    return `one reworded, one added, one taken out; ${await inStep(w)}`;
  },

  async "pick-take"(w) {
    const before = await draftBefore(w);
    const found = saidAgain(read(path.join(w.dir, NARRATION)), before, { least: 6, most: 20 });
    if (!found) throw new StageSkipped(`${NARRATION} has no run of 6 words that is said more than once, away from the draft's last paragraph`);
    note(w, `the narration has ${describeFound(found)}`);
    const { draft, line } = addParagraph(before, found.words);
    fs.writeFileSync(w.draft, draft);
    const dry = await run(w, "comp-roundtrip.ts", "apply", w.dir);
    const offers = offeredTakes(dry.out), takes = offers.find((o) => o.line === line)?.takes ?? [];
    expect(dry, dry.code === 0 && takes.length > 1 && offers.length === 1, `line ${line} alone placed by a guess, with its takes named`);
    const take = takes[takes.length - 1];
    note(w, `line ${line}: takes at ${seconds(takes)}; the last is pinned`);
    fs.writeFileSync(w.draft, pinTake(draft, line, take));
    await applyInPlace(w);
    return `"${found.words}" from ${take.toFixed(2)}, the last of ${takes.length} takes; ${await inStep(w)}`;
  },

  async "pin-interview"(w) {
    const before = await draftBefore(w);
    const found = saidAgain(read(path.join(w.dir, TRANSCRIPT)), before, { least: 3, most: 8 });
    if (!found?.speaker) throw new StageSkipped(`${TRANSCRIPT} has no run of 3 to 8 words that one speaker says more than once, away from the draft's last lines`);
    note(w, `the interview has ${describeFound(found)}`);
    const { draft, line } = addInterviewLine(before, found.speaker, found.words);

    fs.writeFileSync(w.draft, draft);
    const dry = await run(w, "comp-roundtrip.ts", "apply", w.dir);
    expect(dry, dry.code === 0, "exit 0");
    const places = offeredTakes(dry.out).find((o) => o.line === line)?.takes ?? [];
    if (!places.length) {
      await applyInPlace(w);
      return `"${found.words}" means one place where it stands, so there is no {@t} to change; ${await inStep(w)}`;
    }
    const first = places[0], other = places[places.length - 1];
    note(w, `line ${line}: places at ${seconds(places)}; the first is pinned, then the last`);
    fs.writeFileSync(w.draft, pinTake(draft, line, first));
    await applyInPlace(w);
    await inStep(w);

    fs.writeFileSync(w.draft, changePin(read(w.draft), line, other));
    const moved = await applyInPlace(w);
    expect(moved, new RegExp(`^\\s*another take for line ${line}: `, "m").test(moved.out), `line ${line} planned as another take`);
    return `"${found.words}" played from ${first.toFixed(2)}, then from ${other.toFixed(2)}; ${await inStep(w)}`;
  },

  async "hand-cut"(w) {
    const before = await draftBefore(w), project = projectOf(w);
    const [{ name }] = loadEpisodePointers(path.join(w.dir, "data.toml")).compositions;
    const listed = await done(w, undefined, "edit-comp.ts", project, "--comp", name, "--list");
    const clips = clipsListed(listed.out);
    expect(listed, clips.length > 0, "clips with their ids and words");
    const cut = lineOfOneClip(before, clips);
    if (!cut) throw new StageSkipped(`none of the ${clips.length} clips is one interview line of 6 words or more, away from a heading`);
    note(w, `clip ${cut.clip} is line ${cut.line}: "${cut.words}"`);
    const edits = path.join(w.dir, "hand-cut.json");
    fs.writeFileSync(edits, JSON.stringify([{ op: "remove", clip: cut.clip }]));
    await done(w, /^--- Done \(live edit\) ---/m, "edit-comp.ts", project, edits, "--comp", name, "--apply");

    const refused = await run(w, "comp-roundtrip.ts", "apply", w.dir, "--apply");
    expect(refused, refused.code === EXIT.refused && namesCut(refused.out, cut.words), `apply to refuse, and to name one cut, "${cut.words}" (it names ${handCuts(refused.out).length})`);
    expect(refused, read(w.draft) === before, "the draft left as it was");

    const pulled = await done(w, undefined, "pull-draft.ts", w.dir);
    const now = read(w.draft);
    expect(pulled, onlyPins({ before: withoutLine(before, cut.line), after: now }), `the draft without line ${cut.line}, and nothing else changed in it but a {@t}`);
    return `clip ${cut.clip} cut, "${cut.words}": apply refused and named it, the pull took it out; ${await inStep(w)}`;
  },

  async reorder(w) {
    const { draft, words } = firstToEnd(await draftBefore(w));
    note(w, `moved to the end: "${words}"`);
    fs.writeFileSync(w.draft, draft);
    const { plan } = await applyDraft(w);
    const held = await inStep(w);
    const [{ name }] = loadEpisodePointers(path.join(w.dir, "data.toml")).compositions;
    const pulled = await done(w, undefined, "comp-roundtrip.ts", "pull", projectOf(w), "--comp", name, "--out", path.join(w.dir, "comp-pull"));
    const clips = clipsPulled(pulled.out);
    note(w, `${plan.moves} move(s) for one line, in a composition of ${clips ?? "?"} clips`);
    return `the first interview line is the last: ${plan.moves} move(s), of ${clips ?? "?"} clips; ${held}`;
  },
};

// ─── the end of it ───────────────────────────────────────────────────────────

/** The project's title, read as `descript info` reads it. */
async function titleOf(id: string): Promise<string> {
  return (await api<ProjectInfo>("GET", `/projects/${id}`, null, getDescriptJWT())).name ?? "";
}

async function teardown(w: Walk): Promise<string> {
  const id = projectOf(w);
  const title = await titleOf(id);
  const why = notOurs({ id, title, source: w.source });
  if (why) throw new StageFailed(`not deleted: ${why}`);
  const ran = await run(w, "delete-project.ts", id);
  if (ran.code !== 0 || !ran.out.includes(`Deleted ${id}`)) throw new StageFailed(`expected it deleted (exit ${ran.code ?? "none"})`, ran);
  return `deleted "${title}"`;
}

/** Run one stage and print its line. A stage with nothing to try is skipped, and holds. False when it failed, with what the command said last. */
async function stage(w: Walk, name: StageName, act: (w: Walk) => Promise<string>): Promise<boolean> {
  const start = Date.now();
  w.stage = name;
  w.deadline = start + minutesFor(name) * 60_000;
  const line = (mark: string, fact: string): void => say(`${mark}  ${name.padEnd(13)}  ${((Date.now() - start) / 1000).toFixed(0).padStart(4)}s  ${withoutSecrets(fact).replaceAll("\n", " ")}`);
  try {
    line("ok  ", await act(w));
    return true;
  } catch (e) {
    if (e instanceof StageSkipped) {
      note(w, `skipped: ${e.message}`);
      line("skip", e.message);
      return true;
    }
    line("FAIL", e instanceof Error ? e.message : String(e));
    if (e instanceof StageFailed && e.ran) {
      say(`      stage    ${name}: ${STAGES.find((s) => s.name === name)?.asserts}\n      command  ${e.ran.command}\n      its last lines:`);
      say(lastLines(withoutSecrets(e.ran.out), 30).replace(/^/gm, "      | "));
    }
    return false;
  }
}

// ─── the command line ────────────────────────────────────────────────────────

const list = (text: string): string[] => text.split(",").map((s) => s.trim()).filter(Boolean);

function readFixes(text: string): Fix[] {
  return list(text).map((f) => {
    const [from, to, ...more] = f.split("=").map((s) => s.trim());
    if (!from || !to || more.length) throw new FlagError(`--fix: "${f}" is not <heard>=<said>`);
    return { from, to };
  });
}

/** The walk the command line asks for. Nothing is written yet. Throws FlagError. */
function readCommandLine() {
  const { options } = commandFlags({
    values: ["source", "recordings", "speakers", "narration", "narrator", "fix", "until", "from-stage", "project"],
    reads: ["draft", "dir"], writes: ["log"], booleans: ["keep"],
  });
  return orFlagExit(() => {
    const bad = (why: string): FlagError => new FlagError(why);
    const source = options.source && parseProjectId(options.source);
    if (!source) throw bad("--source <project id> is needed: the project the recordings are copied out of, by its full id");
    if (!options.draft) throw bad("--draft <file> is needed");
    if (!fs.existsSync(options.draft)) throw bad(`--draft: no such file: ${options.draft}`);
    let stages: WalkStage[];
    try {
      stages = stagesBetween(options["from-stage"], options.until);
    } catch (e) {
      throw bad((e as Error).message);
    }
    const resumed = [options["from-stage"], options.project, options.dir].filter(Boolean).length;
    if (resumed !== 0 && resumed !== 3) throw bad("--from-stage, --project and --dir go together: they go on with a walk that was kept");
    const project = options.project && parseProjectId(options.project);
    if (options.project && !project) throw bad("--project wants the full id a kept walk printed");
    if (options.dir && stages[0] === "create") throw bad("--from-stage create would make a second project: leave out --project and --dir for a new walk");
    const recordings = list(options.recordings ?? "adam_enhanced.auph.wav,gwyn_enhanced.auph.wav");
    const speakers = list(options.speakers ?? "Adam,Gwyn");
    if (recordings.length !== speakers.length) throw bad(`${recordings.length} --recordings and ${speakers.length} --speakers: one name for each recording`);
    const name = path.basename(options.draft);
    if ([TRANSCRIPT, NARRATION, "narration.clean.md"].includes(name)) throw bad(`--draft: ${name} is the name of another file of the walk`);
    if (!options.dir) {
      try {
        // before anything is made: can its narration be taken out, and its headings and first line edited?
        const draft = fs.readFileSync(options.draft, "utf8");
        removeEnds(draft);
        if (stages.includes("headings")) editHeadings(draft);
        if (stages.includes("reorder")) firstToEnd(draft);
      } catch (e) {
        throw bad(`--draft: ${(e as Error).message}`);
      }
    }
    return {
      source, draft: options.draft, name, project: project || undefined, dir: options.dir, log: options.log, stages, recordings, speakers,
      narration: options.narration ?? "narration_enhanced.auph.wav", narrator: options.narrator ?? "Adam narration",
      fixes: readFixes(options.fix ?? "Halft Factory=half the factory"),
      keep: "keep" in options || options.until !== undefined, until: options.until,
    };
  });
}

async function main(): Promise<void> {
  const asked = readCommandLine();
  if (asked.project && asked.dir) {
    // the same question the teardown asks, before a stage writes to it
    const why = notOurs({ id: asked.project, title: await titleOf(asked.project), source: asked.source });
    if (why) throw new Error(`--project ${asked.project} is not touched: ${why}`);
    const toml = path.join(asked.dir, "data.toml");
    if (fs.existsSync(toml) && loadEpisodePointers(toml).projectId !== asked.project) throw new Error(`${toml} names another project than --project`);
  }
  // a folder of its own above it: dump finds the episode by looking through that one
  const dir = asked.dir ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "live-walk-")), "900");
  const w: Walk = {
    ...asked, dir, draft: path.join(dir, asked.name), logs: asked.log ?? path.join(dir, "logs"), stage: "create", deadline: 0,
    ...(asked.dir ? { resumed: asked.stages[0] } : {}),
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(w.logs, { recursive: true });
  if (!asked.dir) fs.copyFileSync(asked.draft, w.draft);
  else if (!fs.existsSync(w.draft)) throw new Error(`no ${asked.name} in ${dir}`);
  say(`Episode: ${dir}\nLogs:    ${w.logs}\n`);

  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(s, () => {
      if (w.stage === "teardown") return; // it is short, and the last thing
      interrupted = s;
      stopRunning?.();
    });
  }

  let held = true, gone = true;
  try {
    for (const name of asked.stages) {
      held = await stage(w, name, DO[name]);
      if (!held) break;
    }
  } finally {
    if (!w.project) say('no project id was seen, so nothing is deleted. If create was stopped part way, look in Descript for "sandbox - live walk"');
    else if (asked.keep) {
      const last = held ? asked.stages[asked.stages.length - 1] : w.stage;
      const all = stagesBetween();
      const next = held ? all[all.indexOf(last as WalkStage) + 1] : last;
      say(`\nkept     project ${w.project}\n         episode ${dir}`);
      if (next && next !== "create") say(`go on    the same command with --from-stage ${next} --project ${w.project} --dir ${dir}`);
      say(`delete   descript delete ${w.project}`);
    } else {
      gone = await stage(w, "teardown", teardown);
      if (!gone) say(`The project is still there: https://web.descript.com/${w.project}\nTo delete it: descript delete ${w.project}`);
    }
  }
  process.exitCode = !gone ? EXIT.partial : held ? EXIT.done : EXIT.refused;
}

runMain(main);
