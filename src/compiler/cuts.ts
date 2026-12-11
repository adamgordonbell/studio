// `cuts=` on a VIDEO: a hand-written list of ranges to drop from the source. The pipeline turns the drops into the
// same keep-list time map `edits=` uses (EditMap.fromDrops in edit-map.ts), so this file is only the format.

export interface DropRange {
  startMs: number;
  endMs: number;
}

/** Parse a .cuts file: lines of `startMs-endMs`, ignoring comments and blank lines. */
export function parseCutsFile(content: string): DropRange[] {
  const drops: DropRange[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^(\d+)-(\d+)$/.exec(trimmed);
    if (!match) {
      console.warn(`  Warning: ignoring invalid cuts line: "${trimmed}"`);
      continue;
    }
    drops.push({ startMs: parseInt(match[1], 10), endMs: parseInt(match[2], 10) });
  }
  return drops;
}
