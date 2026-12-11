/**
 * Point an existing script.md's VIDEO lines at Descript edit files, leaving everything else alone.
 *
 * Pulling from Descript used to overwrite script.md with bare VIDEO lines; on a project that already has a
 * hand-written script (cues, KIT, graphics) that destroyed it. Now: a VIDEO line whose name matches
 * a downloaded track gets `edits=<file>` (added, or replacing an old edits=/cuts=); unmatched lines,
 * and every other line, are kept byte-for-byte.
 */
export interface VideoEdits {
  /** the VIDEO name in the script (e.g. head) */
  name: string;
  /** the .edits.msm file, relative to the project */
  edits: string;
}

export function setVideoEdits(script: string, tracks: VideoEdits[]): { script: string; updated: string[]; missing: string[] } {
  const byName = new Map(tracks.map((t) => [t.name, t.edits]));
  const updated: string[] = [];
  const out = script.split("\n").map((line) => {
    const m = /^VIDEO\s+(\S+)\s+(\S+)(.*)$/.exec(line);
    if (!m) return line;
    const edits = byName.get(m[1]);
    if (!edits) return line;
    updated.push(m[1]);
    const rest = m[3].replace(/\s+(?:edits|cuts)=\S+/g, "");
    return `VIDEO ${m[1]} ${m[2]}${rest} edits=${edits}`;
  });
  return { script: out.join("\n"), updated, missing: tracks.map((t) => t.name).filter((n) => !updated.includes(n)) };
}
