/**
 * live-walk-stages.ts — the walk of `descript live-walk` (scripts/live-walk.ts): what each stage runs and
 * holds it to. It is written once and run by two drivers. The live one starts the commands as programs
 * against real Descript; the offline one (test/walk-offline.ts) runs the same commands in its own process
 * against a Descript in memory.
 */
import fs from "node:fs";
import path from "node:path";

import { EXIT } from "../cli/exit.js";
import { api, getDescriptJWT } from "../lib/descript-api.js";
import { unlabelledSource } from "../lib/episode/sources.js";
import { loadEpisodePointers } from "../lib/episode/pointers.js";
import {
  addInterviewLine, addParagraph, appliedPlan, changePin, checkHolds, clipsPulled, commandNamed, createdProject, dataToml, describePlan, editHeadings, firstToEnd,
  fixWords, handCuts, headingChanges, clipsListed, interviewEdits, lastLines, lineKinds, lineOfOneClip, namesCut, namesPull, NARRATION, notOurs, offeredTakes, pinTake, removeEnds, restoreEnds, saidAgain,
  STAGES, timesSaid, TRANSCRIPT, withoutLine, withoutSecrets, wordsOff, type AppliedPlan, type Cut, type Fix, type SaidAgain, type StageName, type WalkStage,
} from "../lib/episode/live-walk.js";
import type { ProjectInfo } from "../lib/types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { sourceTexts } from "../lib/episode/comp-plays.js";
import { differences, type Difference } from "../lib/episode/heard-oracle.js";
import { inApp, TYPED, type Follow, type WalkedEpisode } from "../lib/episode/walk-edits.js";
import { Refused } from "../lib/refused.js";
import { mulberry32 } from "../lib/seeded-rng.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { onlyPins } from "../lib/episode/three-way.js";

const NARRATION_SEQUENCE = "Narration";
const IN_STEP = /^In step already:/m;
/** what `apply --apply` ends with when the draft is then in step */
const PLAYS_DRAFT = /^The composition now plays the draft\./m;

export const say = (line: string): void => console.log(withoutSecrets(line));
const minutesFor = (stage: StageName): number => STAGES.find((s) => s.name === stage)?.minutes ?? 5;

/** What a command came to. */
export interface Outcome {
  code: number | null;
  timedOut: boolean;
  /** both streams, line by line as they came */
  out: string;
  stderr: string;
}

/** How the commands of a walk are run. The project itself is read as they read it: over the same transport. */
export interface WalkDriver {
  /** Run one command file of cli/ to its end, or to `deadline` (epoch ms). `episodes` is the folder it may find
   *  an episode in; each line it says goes to `line` as it comes. */
  run(file: string, args: readonly string[], at: { episodes: string; deadline: number; line: (text: string) => void }): Promise<Outcome>;
  /** the signal that stopped the walk, when one did */
  stoppedBy?(): string | undefined;
}

/** What the walk has to remember between stages, in the episode folder, so that a kept one can go on. */
interface Memory {
  interview?: string;
  /** how many words the build said it plays otherwise than the draft */
  off?: number;
  cut?: Cut;
  /** the draft as each stage that edits it found it */
  before?: Partial<Record<StageName, string>>;
}

export interface Walk {
  driver: WalkDriver;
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

export interface Ran extends Outcome { command: string }

export class StageFailed extends Error {
  constructor(message: string, readonly ran?: Ran) {
    super(message);
  }
}

/** There is nothing in this episode for the stage to try. Thrown before it edits anything. */
class StageSkipped extends Error {}

/** Add a line to the stage's log, unless it may hold a credential. */
export function writeLog(w: Walk, line: string): void {
  const index = STAGES.findIndex((s) => s.name === w.stage) + 1;
  fs.appendFileSync(path.join(w.logs, `${String(index).padStart(2, "0")}-${w.stage}.log`), line === "" ? "\n" : withoutSecrets(line) && `${line}\n`);
}

/** Say in the stage's log what the walk itself found or chose. */
export const note = (w: Walk, text: string): void => writeLog(w, `# ${text}`);

/** Run one command of cli/. Its output goes to the stage's log, without the lines that may hold a
 *  credential, and comes back whole. */
export async function run(w: Walk, file: string, ...args: string[]): Promise<Ran> {
  const stopped = w.driver.stoppedBy?.();
  if (stopped && w.stage !== "teardown") throw new StageFailed(`stopped by ${stopped}`);
  const command = ["npx tsx", `cli/${file}`, ...args.map((a) => (/^[\w./:@-]+$/.test(a) ? a : JSON.stringify(a)))].join(" ");
  const write = (line: string): void => writeLog(w, line);
  write(`$ ${command}`);

  const ran = await w.driver.run(file, args, { episodes: path.dirname(w.dir), deadline: w.deadline, line: write });
  write(`(exit ${ran.code ?? "none"}${ran.timedOut ? ", stopped at the time limit" : ""})`);
  write("");
  return { command, ...ran };
}

/** Fail the stage with what the command said, unless `ok`. */
export function expect(w: Walk, ran: Ran, ok: boolean, what: string): void {
  const stopped = w.driver.stoppedBy?.();
  if (stopped) throw new StageFailed(`stopped by ${stopped}`, ran);
  if (ran.timedOut) throw new StageFailed("over the stage's time limit", ran);
  if (!ok) throw new StageFailed(`expected ${what} (exit ${ran.code ?? "none"})`, ran);
}

/** Run a command that has to end in exit 0, and to print `line` where one is given. */
async function done(w: Walk, line: RegExp | undefined, file: string, ...args: string[]): Promise<Ran> {
  const ran = await run(w, file, ...args);
  expect(w, ran, ran.code === 0, "exit 0");
  if (line) expect(w, ran, line.test(ran.out), `a line like ${line.source}`);
  return ran;
}

const read = (file: string): string => fs.readFileSync(file, "utf8");
const memoryFile = (w: Walk): string => path.join(w.dir, "live-walk.json");
const memory = (w: Walk): Memory => (fs.existsSync(memoryFile(w)) ? (JSON.parse(read(memoryFile(w))) as Memory) : {});
const remember = (w: Walk, more: Memory): void => fs.writeFileSync(memoryFile(w), `${JSON.stringify({ ...memory(w), ...more }, null, 2)}\n`);

export function projectOf(w: Walk): string {
  if (!w.project) throw new StageFailed("there is no project yet");
  return w.project;
}

/** `descript check`. */
export async function check(w: Walk): Promise<string> {
  const ran = await run(w, "check-episode.ts", w.dir);
  const c = checkHolds(ran);
  expect(w, ran, c.holds, `every link of check to hold${c.broken.length ? `, not: ${c.broken.join(", ")}` : ""}`);
  return c.labels ? "check holds" : "check holds; the labels are not today's";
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
  expect(w, ran, plan.moves === 0, `a plan that moves no clip, not ${plan.moves} (${describePlan(plan)})`);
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

// ─── the project as the app leaves it ────────────────────────────────────────

/** What `act` prints goes to the stage's log. */
async function logged<T>(w: Walk, act: () => Promise<T>): Promise<T> {
  const { log, warn } = console, to = (...said: unknown[]) => writeLog(w, said.map(String).join(" "));
  Object.assign(console, { log: to, warn: to });
  try {
    return await act();
  } finally {
    Object.assign(console, { log, warn });
  }
}

/** The episode as it is now: the project as Descript has it, and the files. */
export async function episodeNow(w: Walk): Promise<WalkedEpisode> {
  const ptr = loadEpisodePointers(path.join(w.dir, "data.toml")), sources = sourceTexts(ptr);
  if (!sources || ptr.compositions.length !== 1) throw new StageFailed("the episode has no transcripts, or not one composition: run build first");
  const store = new ProjectStore(getDescriptJWT());
  const { stored } = await logged(w, () => store.load(projectOf(w), { force: true }));
  store.discard(projectOf(w));
  return { doc: stored, sources, draft: fs.readFileSync(w.draft, "utf8"), comp: ptr.compositions[0].name };
}

/** Save the composition as edited, as the app would: a commit that is no command's. Why not, when the save gate refuses it. */
export async function saveComposition(w: Walk, after: WalkedEpisode): Promise<string | undefined> {
  const store = new ProjectStore(getDescriptJWT());
  try {
    await logged(w, async () => {
      await store.load(projectOf(w), { force: true });
      await store.save(projectOf(w), resolveProject(structuredClone(after.doc)), { note: { ops: ["live-walk"] } });
    });
    return undefined;
  } catch (e) {
    if (e instanceof Refused) return e.message;
    throw e;
  }
}

/** Commands in a row before the two have to be in step: a pull that leaves a line for an apply, and what that leaves. */
const MOST = 3;
/** `descript check`, whatever it says. */
export const ask = (w: Walk): Promise<Ran> => run(w, "check-episode.ts", w.dir);

const describe = (d: Difference): string => `line ${d.line}, ${d.what}: the draft has "${d.draft}", heard is "${d.plays}"${d.at === undefined ? "" : ` at ${d.at.toFixed(2)}`}`;

/** What `check` may name, run. */
export const COMMAND: Record<Follow, (w: Walk) => Promise<Ran>> = {
  pull: (w: Walk) => run(w, "pull-draft.ts", w.dir),
  sync: (w: Walk) => run(w, "sync-episode.ts", w.dir),
  apply: (w: Walk) => run(w, "comp-roundtrip.ts", "apply", w.dir, "--apply"),
};

/** Run what `check` names until it holds: the commands that took. */
export async function settle(w: Walk, first: Ran): Promise<string[]> {
  const ran: string[] = [];
  for (let checked = first; checked.code !== 0; checked = await ask(w)) {
    const next = commandNamed(checked.out);
    expect(w, checked, next !== undefined && ran.length < MOST, `check to hold, or to name a command that helps${ran.length ? ` (${ran.join(", ")} did not)` : ""}`);
    if (!next) break;
    const did = await COMMAND[next](w);
    expect(w, did, did.code === EXIT.done, `the ${next} that check named to go through`);
    ran.push(next);
  }
  return ran;
}

async function heardAsWritten(w: Walk): Promise<void> {
  const ep = await episodeNow(w);
  // two people over each other: the draft has them one after the other, and the clip plays both
  const other = differences(ep.doc, ep.comp, ep.draft).filter((d) => d.what !== "over each other");
  if (other.length) throw new StageFailed(`check holds, and what is heard is not what the draft says:\n${other.map(describe).join("\n")}`);
}

/** After `check` holds: a pull and a dry apply have nothing to do, and the draft says what is heard. */
export async function settled(w: Walk): Promise<string> {
  await done(w, IN_STEP, "pull-draft.ts", w.dir);
  await done(w, IN_STEP, "comp-roundtrip.ts", "apply", w.dir);
  await heardAsWritten(w);
  return "check holds, and the draft says what is heard";
}

// ─── the stages ──────────────────────────────────────────────────────────────

/** What each stage does. It gives back one fact for its line, and throws when something does not hold. */
export const DO: Record<WalkStage, (w: Walk) => Promise<string>> = {
  async create(w) {
    const title = `sandbox - live walk ${new Date().toISOString().slice(0, 16).replace("T", " ")} (safe to delete)`;
    const ran = await run(w, "create-project.ts", title, "--from", w.source, "--speakers", w.speakers.join(","), ...w.recordings);
    // the project first: one that a failed step left behind is ours to delete
    const { id, sequence } = createdProject(ran.out);
    if (id?.toLowerCase() === w.source.toLowerCase()) throw new StageFailed("create named the source project as the one it made", ran);
    w.project = id;
    expect(w, ran, ran.code === 0, "exit 0");
    expect(w, ran, id !== undefined && sequence !== undefined, "the new project's id and its sequence's name in the output");
    remember(w, { interview: sequence });
    return `project ${id}, sequence "${sequence}"`;
  },

  async "add-media"(w) {
    const project = projectOf(w);
    const ran = await done(w, /^--- Media added/m, "add-media.ts", project, NARRATION_SEQUENCE, "--from", w.source, "--speakers", w.narrator, w.narration);
    const added = createdProject(ran.out);
    expect(w, ran, added.id === project && added.sequence === NARRATION_SEQUENCE, `a sequence "${NARRATION_SEQUENCE}" in ${project}`);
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
      if (file === TRANSCRIPT) expect(w, ran, labelled > 0 && bare === 0, `${file} all labelled lines, not ${labelled} labelled and ${bare} bare`);
      else expect(w, ran, bare > 0 && labelled === 0, `${file} all bare lines, not ${bare} bare and ${labelled} labelled`);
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
      expect(w, put, !/NOT MADE/.test(put.out), "every edit of the interview made, none taken back");
    }
    const synced = await done(w, undefined, "sync-episode.ts", w.dir);
    const now = read(narration), nowSaid = read(interview);
    for (const { kind, from, to } of more.made) {
      expect(w, synced, timesSaid(nowSaid, to) === 1 && timesSaid(nowSaid, from) === 0, `"${to}" in ${TRANSCRIPT} where "${from}" was (${kind})`);
    }
    for (const { from, to } of made) {
      expect(w, synced, timesSaid(now, to) >= timesSaid(text, to) && timesSaid(now, from) <= timesSaid(text, from), `"${to}" in ${NARRATION} where "${from}" was`);
    }
    const all = [...made, ...more.made];
    return all.length ? all.map((f) => `"${f.from}" is now "${f.to}"`).join(", ") : "none of the words to fix is there";
  },

  async label(w) {
    // Before the build and not in it: a build stops itself after five minutes, and labels made for the
    // first time take longer. --no-imprint: the build does without that pass too.
    const ran = await done(w, undefined, "label-project.ts", projectOf(w), "--no-imprint");
    const labelled = Number(/^Labeled (\d+) track\(s\)/m.exec(ran.out)?.[1]);
    expect(w, ran, labelled === w.recordings.length + 1, `labels for ${w.recordings.length + 1} tracks`);
    return `${labelled} tracks`;
  },

  async build(w) {
    const speakers = [`narrator:${w.narrator}`, ...w.speakers.map((s) => `${s.toLowerCase()}:${s}`)].join(",");
    const ran = await done(w, /^--- Done \(live edit\) ---/m, "build-project.ts", projectOf(w), "--draft", w.draft, "--speakers", speakers);
    const { compositions } = loadEpisodePointers(path.join(w.dir, "data.toml"));
    expect(w, ran, compositions.length === 1 && compositions[0].draft === w.draft, "the composition and its draft in data.toml");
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
    expect(w, first, (link || !off) && wordsOff(first.out) === off, off ? `check to fail on the ${off} word(s) the build named` : "check to name no word, as the build named none");
    if (off) expect(w, first, namesPull(first.out), "check to name pull");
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
    expect(w, dry, dry.code === 0 && /^\s*\+ new, line \d+/m.test(dry.out), "the paragraphs planned as new lines");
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
    expect(w, ran, changes.length === 3 && of.every((start) => changes.some((c) => c.startsWith(start))), `the plan to list those three headings, and no other of the ${changes.length} it has`);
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
    expect(w, dry, dry.code === 0 && takes.length > 1 && offers.length === 1, `line ${line} alone placed by a guess, with its takes named`);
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
    expect(w, dry, dry.code === 0, "exit 0");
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
    expect(w, moved, new RegExp(`^\\s*another take for line ${line}: `, "m").test(moved.out), `line ${line} planned as another take`);
    return `"${found.words}" played from ${first.toFixed(2)}, then from ${other.toFixed(2)}; ${await inStep(w)}`;
  },

  async "hand-cut"(w) {
    const before = await draftBefore(w), project = projectOf(w);
    const [{ name }] = loadEpisodePointers(path.join(w.dir, "data.toml")).compositions;
    const listed = await done(w, undefined, "edit-comp.ts", project, "--comp", name, "--list");
    const clips = clipsListed(listed.out);
    expect(w, listed, clips.length > 0, "clips with their ids and words");
    const cut = lineOfOneClip(before, clips);
    if (!cut) throw new StageSkipped(`none of the ${clips.length} clips is one interview line of 6 words or more, away from a heading`);
    note(w, `clip ${cut.clip} is line ${cut.line}: "${cut.words}"`);
    const edits = path.join(w.dir, "hand-cut.json");
    fs.writeFileSync(edits, JSON.stringify([{ op: "remove", clip: cut.clip }]));
    await done(w, /^--- Done \(live edit\) ---/m, "edit-comp.ts", project, edits, "--comp", name, "--apply");

    const refused = await run(w, "comp-roundtrip.ts", "apply", w.dir, "--apply");
    expect(w, refused, refused.code === EXIT.refused && namesCut(refused.out, cut.words), `apply to refuse, and to name one cut, "${cut.words}" (it names ${handCuts(refused.out).length})`);
    expect(w, refused, read(w.draft) === before, "the draft left as it was");

    const pulled = await done(w, undefined, "pull-draft.ts", w.dir);
    const now = read(w.draft);
    expect(w, pulled, onlyPins({ before: withoutLine(before, cut.line), after: now }), `the draft without line ${cut.line}, and nothing else changed in it but a {@t}`);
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

  async "typed-text"(w) {
    await draftBefore(w);
    const said: string[] = [];
    for (const [i, { kind, names }] of TYPED.entries()) {
      const ep = await episodeNow(w), after = inApp[kind](ep, mulberry32(i));
      if (JSON.stringify(after.doc) === JSON.stringify(ep.doc)) throw new StageFailed(`there is nothing in the composition to do this to: ${kind}`);
      note(w, kind);
      const why = await saveComposition(w, after);
      if (why) throw new StageFailed(`the save gate refuses what the app writes (${kind}): ${lastLines(why, 1)}`);
      const checked = await ask(w), named = checked.code === 0 ? undefined : commandNamed(checked.out);
      expect(w, checked, named === names && (names === undefined) === (checked.code === 0), `check to ${names ? `name ${names}` : "hold"} after this: ${kind}`);
      const ran = await settle(w, checked);
      if (!names && read(w.draft) !== ep.draft) throw new StageFailed(`the draft changed after this: ${kind}`);
      await settled(w);
      said.push(`${kind}: ${ran.join(", ") || "nothing to run"}`);
    }
    return `${said.join("; ")}; check holds after each`;
  },
};

// ─── the end of it ───────────────────────────────────────────────────────────

/** The project's title, read as `descript info` reads it. */
export async function titleOf(id: string): Promise<string> {
  return (await api<ProjectInfo>("GET", `/projects/${id}`, null, getDescriptJWT())).name ?? "";
}

export async function teardown(w: Walk): Promise<string> {
  const id = projectOf(w);
  const title = await titleOf(id);
  const why = notOurs({ id, title, source: w.source });
  if (why) throw new StageFailed(`not deleted: ${why}`);
  const ran = await run(w, "delete-project.ts", id);
  if (ran.code !== 0 || !ran.out.includes(`Deleted ${id}`)) throw new StageFailed(`expected it deleted (exit ${ran.code ?? "none"})`, ran);
  return `deleted "${title}"`;
}

/** Run one stage and print its line. A stage with nothing to try is skipped, and holds. False when it failed, with what the command said last. */
export async function stage(w: Walk, name: StageName, act: (w: Walk) => Promise<string>): Promise<boolean> {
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
