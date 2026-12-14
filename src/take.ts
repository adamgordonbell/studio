// A take: one recording a project cuts from, and what has been done to it.
//
// The project.yaml beside a cut (the folder of a VIDEO line's `edits=`) already links the Descript composition.
// A `take:` block in the same file says which file is the recording as it came from Descript, which file carries
// the treated picture and how it was treated, and which enhanced sound it uses:
//
//   take:
//     source: head-raw.mp4            # the recording, untouched
//     picture:
//       file: head.mp4                # what the scripts play
//       grade: cut                    # cut = only the Descript cut's frames (<file>.keeps.json has the ranges),
//                                     # full = the whole take, off = not graded
//       whiten: 0.6                   # teeth whitening strength, or off
//       keeps: ../full/head.mp4.keeps.json   # only when the ranges are recorded somewhere else (a second cut
//                                     # of a take another folder graded)
//       headroom: 25%                 # `prep headroom`: rows added on top, the clipped cap drawn into them
//                                     # (<file>.headroom.json has the settings and the fit)
//     audio:
//       file: audio/host_enhanced.auph.wav
//       by: auphonic gentle
//       in: head.mp4, main.mp4        # the files that sound was put into
//
// Paths are relative to the project.yaml. Nothing here runs a grade or an enhance: the record is what was done, so
// it is not done twice and `studio status` can say whether the files still match it (src/commands/status.ts).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface TakeRecord {
  source?: string;
  picture?: { file?: string; grade?: string; whiten?: string; keeps?: string; headroom?: string };
  audio?: { file?: string; by?: string; in?: string };
}

interface Tree {
  [key: string]: string | Tree;
}

/**
 * The `take:` block of a project.yaml, or null when it has none. Reads only what the block uses: nested
 * `key: value` lines indented with spaces, `#` comments, optional quotes. (project.yaml is written and read as
 * plain text everywhere else too; see descript/cli/export-edits.ts.)
 */
export function parseTake(yaml: string): TakeRecord | null {
  const lines = yaml.split("\n");
  const start = lines.findIndex((l) => /^take:\s*(#.*)?$/.test(l));
  if (start < 0) return null;
  const root: Tree = {};
  const stack: { indent: number; node: Tree }[] = [{ indent: 0, node: root }];
  for (const raw of lines.slice(start + 1)) {
    const line = raw.replace(/\s+#.*$/, "").replace(/\s+$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) break; // the next top-level key
    const m = /^([\w-]+):\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].node;
    if (m[2] === "") {
      const node: Tree = {};
      parent[m[1]] = node;
      stack.push({ indent, node });
    } else {
      parent[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
    }
  }
  return root as TakeRecord;
}

/** The take recorded in <dir>/project.yaml, or null (no file, or no `take:` in it). */
export function readTake(dir: string): TakeRecord | null {
  const file = path.join(dir, "project.yaml");
  return existsSync(file) ? parseTake(readFileSync(file, "utf-8")) : null;
}

/** The keep ranges of a .edits.msm, in ms of the take. */
export function keepsOf(msm: string): [number, number][] {
  return msm
    .split("\n")
    .map((l) => l.split("#")[0].trim())
    .filter((l) => /^\d+-\d+$/.test(l))
    .map((l) => l.split("-").map(Number) as [number, number]);
}

/**
 * The parts of a cut that a picture graded only over `processedMs` does not cover: those frames are black in it.
 * A Descript keep can run a few frames past the end of the take; there are no frames there to grade, so each keep
 * stops 200 ms short of the source's end (else every compile regrades the whole cut).
 */
export function uncoveredKeeps(
  msm: string,
  processedMs: [number, number][],
  sourceEndMs = Infinity,
): [number, number][] {
  return keepsOf(msm)
    .map(([a, b]) => [a, Math.min(b, sourceEndMs - 200)] as [number, number])
    .filter(([a, b]) => b > a && !processedMs.some(([pa, pb]) => pa <= a && b <= pb));
}

const line = (indent: number, key: string, value: string | undefined): string[] =>
  value === undefined ? [] : [`${" ".repeat(indent)}${key}: ${value}`];

/** A take record as its `take:` block. */
export function formatTake(t: TakeRecord): string {
  const out = ["take:", ...line(2, "source", t.source)];
  if (t.picture) {
    const p = t.picture;
    out.push("  picture:", ...line(4, "file", p.file), ...line(4, "grade", p.grade), ...line(4, "whiten", p.whiten));
    out.push(...line(4, "keeps", p.keeps), ...line(4, "headroom", p.headroom));
  }
  if (t.audio) {
    const a = t.audio;
    out.push("  audio:", ...line(4, "file", a.file), ...line(4, "by", a.by), ...line(4, "in", a.in));
  }
  return out.join("\n") + "\n";
}

/**
 * A project.yaml with its `take:` block replaced by `take` (added at the end when it has none). Everything outside
 * the block is kept as written, the descript: block above all: `descript sync-edits` edits that one in place.
 */
export function withTake(yaml: string, take: TakeRecord): string {
  const lines = yaml.split("\n");
  const start = lines.findIndex((l) => /^take:\s*(#.*)?$/.test(l));
  const block = formatTake(take);
  if (start < 0) return (yaml && !yaml.endsWith("\n") ? yaml + "\n" : yaml) + (yaml.trim() ? "\n" : "") + block;
  let end = start + 1;
  while (end < lines.length && !/^\S/.test(lines[end])) end++;
  const after = lines.slice(end).join("\n");
  return lines.slice(0, start).join("\n") + (start ? "\n" : "") + block + (after.trim() ? "\n" + after : "");
}
