// `cuts=` on a VIDEO: a hand-written list of ranges to drop from the source. The pipeline turns the drops into the
// same keep-list time map `edits=` uses (EditMap.fromDrops in edit-map.ts), so this file is only the format.
import { parseKeeps } from "./keeps";

export interface DropRange {
  startMs: number;
  endMs: number;
}

/** The drops in a .cuts file: the lines of an .edits.msm (parseKeeps), listing what goes instead of what stays. */
export function parseCutsFile(content: string): DropRange[] {
  const drops = parseKeeps(content, (line) => {
    console.warn(`  Warning: ignoring invalid cuts line: "${line}"`);
  });
  return drops.map(([startMs, endMs]) => ({ startMs, endMs }));
}
