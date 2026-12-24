/**
 * lib/carry-transcript.ts — the edits that give a project's tracks another project's words, for the
 * same recordings (`descript carry-transcript`).
 */
import { carryRecordingWordsEdit } from "./recording-words.js";
import type { Edit } from "./store/types.js";
import type { ResolvedProject, ResolvedTrack } from "./types.js";

const lower = (s: string | undefined) => (s ?? "").trim().toLowerCase();
const audioDur = (t: ResolvedTrack) => (t.mediaRef as { audio?: { duration?: number } }).audio?.duration;

/** Each track of `project` given every word of the source track of its name, played there or not:
 *  the recording is the same, and a stretch silenced in either project may be restored in this one. */
export function carryTranscriptEdits(project: ResolvedProject, source: ResolvedProject, tolS: number): { edits: Edit[]; problems: string[]; lines: string[] } {
  const nameToId = new Map<string, string>();
  for (const v of project.voiceMap.voices) nameToId.set(lower(v.name), v.id);

  const edits: Edit[] = [];
  const problems: string[] = [];
  const lines: string[] = [];
  for (const t of project.tracks) {
    const name = t.scene.name ?? t.mediaRef.id;
    const from = source.tracks.find((s) => lower(s.scene.name) === lower(name));
    if (!from) {
      problems.push(`track "${name}": no track of that name in the source (it has ${source.tracks.map((s) => `"${s.scene.name}"`).join(", ")})`);
      continue;
    }
    const a = audioDur(from);
    const b = audioDur(t);
    if (a === undefined || b === undefined || Math.abs(a - b) > tolS) {
      problems.push(`track "${name}": audio is ${b?.toFixed(3)} s here and ${a?.toFixed(3)} s in the source — not the same file, the word times would not apply`);
      continue;
    }
    let unmapped: string | undefined;
    const edit = carryRecordingWordsEdit(t, from, (w) => {
      const sid = w.speaker?.speakerId;
      if (!sid) return w;
      const id = nameToId.get(lower(source.voiceMap.byId.get(sid)));
      if (!id) unmapped ??= source.voiceMap.byId.get(sid) ?? sid;
      return { ...w, speaker: { ...w.speaker, speakerId: id ?? sid } };
    });
    if (unmapped) {
      problems.push(`track "${name}": the source's speaker "${unmapped}" has no voice of that name here (have ${[...nameToId.keys()].join(", ")})`);
      continue;
    }
    lines.push(`"${name}": ${t.alignment.length} words → ${from.alignment.length} from the source`);
    edits.push(edit);
  }
  return { edits, problems, lines };
}
