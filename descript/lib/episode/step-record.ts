/**
 * lib/episode/step-record.ts — the draft a composition was last in step with, kept beside data.toml in
 * `.in-step/<composition>.json`, so that a command can tell whose a difference is (three-way.ts).
 *
 * The record is a draft that a pull of the composition changes nothing in: the draft itself where the two
 * are in step, else what a pull made of it. That says all there is to know of the composition's state
 * then. What was done to it since is asked of the project as it is now, by a pull into the record: a
 * change of level, an effect or a silence trim is no change, and a cut is named in the draft's own lines.
 *
 * Written by `build`, `pull` and `apply --apply` when they are done, by any of them and `check` when they
 * find the two in step, and carried along by `sync`. Never by a command that only finds a difference. One that is missing, is of
 * another project or cannot be read is no record: the commands then do as they did before there was one.
 */

import fs from "node:fs";
import path from "node:path";

import type { DescriptDocument } from "../types.js";
import { pullComposition } from "./comp-plays.js";
import { applyDoesNothing } from "../comp-roundtrip/apply-draft.js";
import type { EpisodePointers } from "./pointers.js";
import type { Sources } from "./sources.js";
import { movedOf, onlyPins, threeWay, type Moved, type ThreeWay } from "./three-way.js";

/** The folder the records are in, beside data.toml. */
export const RECORDS = ".in-step";

type Of = Pick<EpisodePointers, "episodeDir" | "projectId">;
const fileOf = (ep: Of, comp: string): string => path.join(ep.episodeDir, RECORDS, `${encodeURIComponent(comp)}.json`);

export function readRecord(ep: Of, comp: string): string | undefined {
  try {
    const r = JSON.parse(fs.readFileSync(fileOf(ep, comp), "utf8")) as { project?: unknown; composition?: unknown; draft?: unknown };
    return r.project === ep.projectId && r.composition === comp && typeof r.draft === "string" ? r.draft : undefined;
  } catch {
    return undefined;
  }
}

/** Failing to write is said, and stops nothing: the command's own work is done by then. */
export function writeRecord(ep: Of, comp: string, draft: string): void {
  if (readRecord(ep, comp) === draft) return;
  const file = fileOf(ep, comp);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ project: ep.projectId, composition: comp, draft }, null, 1)}\n`);
  } catch (e) {
    console.warn(`   (not recorded in ${file} that the two are in step: ${(e as Error).message})`);
  }
}

/** Whose each difference is, and the record as it would be after a pull. */
export interface Since extends ThreeWay {
  moved: Exclude<Moved, "unknown">;
  played: string;
}

/** What was changed since the record, in the draft and in composition `comp` as `doc` has it. A `{@t}` of the
 *  draft that no apply would follow is no change of the draft's: the pull writes it as the composition plays it. */
export async function sinceRecord(doc: DescriptDocument, sources: Sources<string>, comp: string, recorded: string, draft: string): Promise<Since> {
  const { draft: played } = await pullComposition(structuredClone(doc), sources, comp, recorded);
  const s = threeWay(recorded, draft, played), moved = movedOf(s);
  if (moved === "draft" && s.mine.every(onlyPins) && await applyDoesNothing(doc, sources, comp, draft)) {
    const now = (await pullComposition(structuredClone(doc), sources, comp, draft)).draft;
    return { draft: now, mine: [], theirs: s.theirs, both: [], moved: "neither", played: now };
  }
  return { ...s, moved, played };
}
