/**
 * live-walk-fuzz.ts — a step of `descript live-walk --fuzz <seed>`: one edit drawn at random
 * (lib/episode/walk-edits.ts), then the command that makes the other side follow, as `check` names it. After
 * it `check` holds, and what is heard is what the draft says by a reckoning that shares no code with `check`
 * (lib/episode/heard-oracle.ts).
 *
 * Step n of a seed draws the same whatever came before it. Which line it takes depends on the episode, so
 * what a step starts from is kept in `fuzz/<step>/` of the episode folder; test/live-walk-fuzz.test.ts walks
 * a kept step again with no Descript.
 */
import fs from "node:fs";
import path from "node:path";

import { EXIT } from "../cli/exit.js";
import { getDescriptJWT } from "../lib/descript-api.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { differences, type Difference } from "../lib/episode/heard-oracle.js";
import { commandNamed, lastLines } from "../lib/episode/live-walk.js";
import { sourceTexts } from "../lib/episode/comp-plays.js";
import { loadEpisodePointers } from "../lib/episode/pointers.js";
import { RECORDS } from "../lib/episode/step-record.js";
import { COMPOSITION, DRAFT, pick, type WalkedEpisode } from "../lib/episode/walk-edits.js";
import { Refused } from "../lib/refused.js";
import { mulberry32 } from "../lib/seeded-rng.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { expect, note, projectOf, run, StageFailed, writeLog, type Ran, type Walk } from "./live-walk-stages.js";

/** Commands in a row before the two have to be in step: a pull that leaves a line for an apply, and what that leaves. */
const MOST = 3;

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
async function episodeNow(w: Walk): Promise<WalkedEpisode> {
  const ptr = loadEpisodePointers(path.join(w.dir, "data.toml")), sources = sourceTexts(ptr);
  if (!sources || ptr.compositions.length !== 1) throw new StageFailed("the episode has no transcripts, or not one composition: run build first");
  const store = new ProjectStore(getDescriptJWT());
  const { stored } = await logged(w, () => store.load(projectOf(w), { force: true }));
  store.discard(projectOf(w));
  return { doc: stored, sources, draft: fs.readFileSync(w.draft, "utf8"), comp: ptr.compositions[0].name };
}

/** Save the composition as edited, as the app would: a commit that is no command's. Why not, when the save gate refuses it. */
async function saveComposition(w: Walk, after: WalkedEpisode): Promise<string | undefined> {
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

/** The files a step starts from, beside the project's document. */
const KEPT = ["data.toml", "transcript.md", "narration.md", RECORDS];
export interface KeptStep { seed: number; step: number; project: string; draft: string }

/** The folder a step's start is kept in. */
export const keptIn = (w: Walk, step: number): string => path.join(w.dir, "fuzz", String(step));

function keep(w: Walk, seed: number, step: number, { doc }: WalkedEpisode): void {
  const dir = keptIn(w, step);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const f of [...KEPT, path.basename(w.draft)]) if (fs.existsSync(path.join(w.dir, f))) fs.cpSync(path.join(w.dir, f), path.join(dir, f), { recursive: true });
  fs.writeFileSync(path.join(dir, "document.json"), JSON.stringify(doc));
  fs.writeFileSync(path.join(dir, "step.json"), JSON.stringify({ seed, step, project: projectOf(w), draft: path.basename(w.draft) } satisfies KeptStep));
}

const describe = (d: Difference): string => `line ${d.line}, ${d.what}: the draft has "${d.draft}", heard is "${d.plays}"${d.at === undefined ? "" : ` at ${d.at.toFixed(2)}`}`;

const COMMAND = {
  pull: (w: Walk) => run(w, "pull-draft.ts", w.dir),
  apply: (w: Walk) => run(w, "comp-roundtrip.ts", "apply", w.dir, "--apply"),
};

/** Run what `check` names until it holds: the commands that took. */
async function settle(w: Walk, first: Ran): Promise<string[]> {
  const ran: string[] = [];
  for (let checked = first; checked.code !== 0; checked = await run(w, "check-episode.ts", w.dir)) {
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

/** Step `n` of a seed. */
export const fuzzStep = (seed: number, n: number) => async (w: Walk): Promise<string> => {
  const r = mulberry32(seed * 1000 + n), ep = await episodeNow(w);
  keep(w, seed, n, ep);
  const [side, edits, follow] = r() < 0.5 ? (["draft", DRAFT, "apply"] as const) : (["composition", COMPOSITION, "pull"] as const);
  const name = pick(r, Object.keys(edits)), said = `seed ${seed} step ${n}, ${side}: ${name}`;
  note(w, said);
  try {
    const after = edits[name](ep, r);
    if (after.draft === ep.draft && JSON.stringify(after.doc) === JSON.stringify(ep.doc)) return `${said}; there is nothing here to do it to`;

    if (side === "composition") {
      const why = await saveComposition(w, after);
      if (why) return `${said}; the save gate refuses it: ${lastLines(why, 1).slice(0, 160)}`;
    } else fs.writeFileSync(w.draft, after.draft);

    const did = await COMMAND[follow](w);
    if (side === "draft" && did.code === EXIT.refused) {
      const now = await episodeNow(w);
      expect(w, did, did.stderr.trim() !== "" || /✗/.test(did.out), "a refusal to say why");
      expect(w, did, now.draft === after.draft && JSON.stringify(now.doc) === JSON.stringify(ep.doc), "a refused apply to change nothing");
      fs.writeFileSync(w.draft, ep.draft);
      const ran = await settle(w, await run(w, "check-episode.ts", w.dir));
      if (ran.length) throw new StageFailed(`the draft taken back is not in step: check named ${ran.join(", ")}`);
      return `${said}; apply refuses it, and nothing is changed`;
    }
    expect(w, did, did.code === EXIT.done, `${follow} to go through`);
    const more = await settle(w, await run(w, "check-episode.ts", w.dir));
    await heardAsWritten(w);
    return `${said}; ${[follow, ...more].join(", ")}; check holds, and the draft says what is heard`;
  } catch (e) {
    if (e instanceof Error) e.message = `${said}; ${e.message}`;
    throw e;
  }
};
