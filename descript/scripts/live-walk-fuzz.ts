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
import { lastLines } from "../lib/episode/live-walk.js";
import { RECORDS } from "../lib/episode/step-record.js";
import { EDITS, pick, type Follow, type Step, type WalkedEpisode } from "../lib/episode/walk-edits.js";
import { mulberry32 } from "../lib/seeded-rng.js";
import { ask as check, COMMAND, episodeNow, expect, note, projectOf, saveComposition, settle, settled, StageFailed, type Walk } from "./live-walk-stages.js";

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

/** Every kind of edit, with the command that follows it. */
const KINDS = (Object.keys(EDITS) as Follow[]).flatMap((follow) => Object.entries<Step>(EDITS[follow]).map(([name, step]) => [follow, name, step] as const));

/** Step `n` of a seed. */
export const fuzzStep = (seed: number, n: number) => async (w: Walk): Promise<string> => {
  const r = mulberry32(seed * 1000 + n), ep = await episodeNow(w);
  keep(w, seed, n, ep);
  const side = r() < 0.5 ? "draft" : "composition";
  const [follow, name, step] = pick(r, KINDS.filter(([command]) => (command === "apply") === (side === "draft")));
  const said = `seed ${seed} step ${n}, ${side}: ${name}`;
  note(w, said);
  try {
    const after = step(ep, r);
    if (after.draft === ep.draft && JSON.stringify(after.doc) === JSON.stringify(ep.doc)) return `${said}; there is nothing here to do it to`;

    if (side === "composition") {
      const why = await saveComposition(w, after);
      if (why) return `${said}; the save gate refuses it: ${lastLines(why, 1).slice(0, 160)}`;
    } else fs.writeFileSync(w.draft, after.draft);

    if (follow === "sync") { // two people over each other: the word may be one the sequence does not have
      const ran = await settle(w, await check(w));
      return `${said}; ${ran.join(", ") || "nothing to run"}; ${await settled(w)}`;
    }
    const did = await COMMAND[follow](w);
    if (side === "draft" && did.code === EXIT.refused) {
      const now = await episodeNow(w);
      expect(w, did, did.stderr.trim() !== "" || /✗/.test(did.out), "a refusal to say why");
      expect(w, did, now.draft === after.draft && JSON.stringify(now.doc) === JSON.stringify(ep.doc), "a refused apply to change nothing");
      fs.writeFileSync(w.draft, ep.draft);
      const ran = await settle(w, await check(w));
      if (ran.length) throw new StageFailed(`the draft taken back is not in step: check named ${ran.join(", ")}`);
      return `${said}; apply refuses it, and nothing is changed`;
    }
    expect(w, did, did.code === EXIT.done, `${follow} to go through`);
    const more = await settle(w, await check(w));
    return `${said}; ${[follow, ...more].join(", ")}; ${await settled(w)}`;
  } catch (e) {
    if (e instanceof Error) e.message = `${said}; ${e.message}`;
    throw e;
  }
};
