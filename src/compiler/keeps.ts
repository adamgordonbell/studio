// The keep lines of an .edits.msm: `startMs-endMs` of the recording, one a line, in the order they play. A `#` starts
// a comment, on a line of its own or after a keep, and spaces around the numbers are allowed. The one reader in
// TypeScript, so the cut, face detection, the grade and `studio status` see the same keeps, and `cuts=` (cuts.ts),
// whose lines are the same but list drops, takes the same lines; the Python scripts that
// read the file (generate-face-bounds.py, grade-whiten.py, prep-headroom.py) take the same lines.
import type { Range } from "../lib/ranges";

/** The keeps in `text`, in file order. A line that is neither a keep nor a comment is left out and given to `onInvalid`. */
export function parseKeeps(text: string, onInvalid?: (line: string) => void): Range[] {
  const keeps: Range[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.split("#")[0].trim();
    if (!line) continue;
    const m = /^(\d+)\s*-\s*(\d+)$/.exec(line);
    if (m) keeps.push([Number(m[1]), Number(m[2])]);
    else onInvalid?.(raw.trim());
  }
  return keeps;
}
