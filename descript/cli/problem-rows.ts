/**
 * problem-rows.ts — the open project's Problems rows, each under the id the command line gives it, and
 * where each was last seen.
 *
 *   in      a composition's `/lint`
 *   out     its rows with their ids; what an earlier run remembered of them
 *   owns    the id, and the record of rows seen (~/.cache/studio/descript/problems-seen/<project>.json)
 *   not     which of them are asked for (cli/problems.ts), nor what a change did to them (cli/acting.ts)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CompT } from "../lib/clock-types.js";
import type { FindingRow, LintResponse } from "../lib/fst/routes.js";
import { updateStateFile } from "../lib/fst/state-dir.js";
import { startLabel } from "../lib/lint/finding-time.js";
import { identitySpeaker } from "../lib/lint/rule-names.js";
import { namedBy } from "../lib/place.js";
import { seenOf, severalRows, withIds, type IdRow, type Seen } from "../lib/problem-loop.js";
import { formatTime } from "../lib/utils.js";
import { compClips, editState, get, projectRead } from "./fst-client.js";

/** Short and lasting: made from the row's place on the recordings, which no edit moves. */
export function rowId(r: FindingRow): string {
  const on = r.raw && namedBy(r.raw);
  const at = on
    ? `${on[0]}:${on[1][0].toFixed(2)}`
    : r.srcStart == null && r.tauId
      ? `${r.tauId}:${((r.compTimeEnd ?? r.compTime ?? 0) - (r.compTime ?? 0)).toFixed(1)}` // only a composition time (it moves with every edit upstream): the clip and the stretch's length
      : `${r.spanClock ?? ""}:${(r.srcStart ?? r.compTime ?? 0).toFixed(2)}:${(r.srcEnd ?? 0).toFixed(2)}`;
  return crypto.createHash("sha1").update(`${r.rule}|${at}|${identitySpeaker(r)}`).digest("hex").slice(0, 5);
}

/** Every row of a composition (the open one when none is named), those resolved and ignored too. */
export async function listRows(comp: string | undefined): Promise<{ comp: string; every: IdRow[]; notRun: string[] }> {
  await editState(); // a write still relinting: wait for its rows
  const d = await get<LintResponse>(`/lint${comp ? `?comp=${encodeURIComponent(comp)}` : ""}`);
  // Ids are given over EVERY row before any filter, so that one names the same row under `--tier fix` as in the full list.
  const found = d.issues.filter((r): r is FindingRow => !r.mark).sort((a, b) => (a.compTime ?? a.srcStart ?? 0) - (b.compTime ?? b.srcStart ?? 0));
  const several = severalRows(found, rowId, Object.keys(loadSeen()[d.comp] ?? {}));
  const clips = several.size ? (await compClips(d.comp)).clips : [];
  const clipOf = (r: FindingRow) => r.tauId ?? clips.find((c) => r.compTime != null && c.outStart <= r.compTime && r.compTime < c.outEnd)?.tauId;
  const every = withIds(found, rowId, several, clipOf);
  remember(d.comp, every);
  return { comp: d.comp, every, notRun: d.notRun };
}

// ── where rows were: found again once a change has made one go ──

const seenFile = () => path.join(os.homedir(), ".cache", "studio", "descript", "problems-seen", `${projectRead() ?? "unknown"}.json`);
type SeenStore = Record<string, Record<string, Seen>>;
function loadSeen(): SeenStore {
  try {
    return JSON.parse(fs.readFileSync(seenFile(), "utf8")) as SeenStore;
  } catch {
    return {};
  }
}
/** the ids seen before this run, per comp (rows a change made are the ones not in it) */
let known: SeenStore | undefined;
export const knownRows = (comp: string): Record<string, Seen> => known?.[comp] ?? {};
function remember(comp: string, list: IdRow[]): void {
  known ??= loadSeen();
  const now = Date.now();
  try {
    updateStateFile(seenFile(), { read: loadSeen, text: (store) => JSON.stringify(store) }, (store) => {
      const m = store[comp] ?? {};
      return { ...store, [comp]: { ...m, ...Object.fromEntries(list.map((r) => [r.id, seenOf(r, m[r.id], now)])) } };
    });
  } catch {
    /* a cache: losing it only loses the recheck of a row that is gone */
  }
}

/** Where a row is, as a list shows it. */
export const rowAt = (r: FindingRow) => (r.at ? startLabel(r.at) : r.compTime != null ? formatTime(r.compTime) : r.srcStart != null ? `seq ${formatTime(r.srcStart)}` : "—");

/** Where a remembered row's spot plays now: its clip edge if the clip is still there, else where it was. */
export async function spotNow(comp: string, was: Seen): Promise<CompT | null> {
  if (was.tauId && was.edge) {
    const c = (await compClips(comp))?.clips.find((x) => x.tauId === was.tauId);
    if (c) return was.edge === "start" ? c.outStart : c.outEnd;
  }
  return was.compTime;
}

