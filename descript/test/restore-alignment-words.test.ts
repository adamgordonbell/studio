/**
 * restore-alignment-words.test.ts — `restore-alignment` puts a recording's words back from a
 * backup: the text of its own transcript, which plays the whole recording, says every word of it,
 * the ones a silence on the track covers included, and a struck clip's text is put back like any
 * other's. Both used to be rendered from the words the backup's track PLAYS, or not at all.
 */
import { describe, it, expect } from "vitest";
import { tierStoredBreaks } from "./ui-edit-slice.js";
import { backupWords, restoreWords } from "../cli/restore-alignment.js";
import { applyFstEdit } from "../lib/fst/edits.js";
import { asTrack } from "../lib/clock-types.js";
import { storeWords } from "../lib/doc-helpers.js";
import { notBefore } from "../lib/no-new.js";
import { textProblems } from "../lib/checked-clips.js";
import type { DescriptDocument, ResolvedProject, Tau } from "../lib/types.js";
import { trackById } from "../lib/id-types.js";

const words = (s: string) => s.split(/\s+/).filter(Boolean);
const trackOf = (p: ResolvedProject, id: string) => p.tracks.find((t) => t.mediaRef.id === id)!;

/** The document with every second word of one recording lost from its alignment, and its clips blank. */
function decimated(p: ResolvedProject, id: string): DescriptDocument {
  const doc = structuredClone(p.doc);
  const meta = doc.mediaLibrary.mediaRefs.find((r) => r.id === id)!.voiceover!.metadata!;
  storeWords(meta, { alignment: meta.alignment!.filter((_, i) => i % 2 === 0) });
  const blank = (taus: Tau[]) => { for (const t of taus) if (t.audioSegment?.mediaRefId === id) t.text.string = " "; };
  for (const s of [...doc.sequenceScenes!, ...doc.transcripts!]) blank(s.timeline?.superTau?.taus ?? []);
  return doc;
}

describe("restore-alignment", () => {
  it("gives the transcript of a silenced track every word, and a struck clip its text", () => {
    const start = tierStoredBreaks().p0;
    const t0 = start.sequences[0].tracks[0];
    const run = t0.formattedWords.slice(300, 303);
    const p = applyFstEdit(start, { op: "redact", clock: "track", track: trackById(t0.mediaRef.id), s0: asTrack(run[0].startTime), s1: asTrack(run[2].endTime) });
    const id = t0.mediaRef.id;
    const struck = trackOf(p, id).scene.timeline.superTau.taus.find((t) => t.audioSegment?.mediaRefId && words(t.text.string).length > 3)!;
    const before = textProblems(p.doc);
    const said = words(struck.text.string);

    const live = decimated(p, id);
    for (const s of live.sequenceScenes!) for (const t of s.timeline.superTau.taus) if (t.id === struck.id) t.isBlocked = true;
    const out = restoreWords(live, [id], backupWords(p));

    const track = trackOf(out, id);
    expect(track.alignment.length).toBe(trackOf(p, id).alignment.length);
    expect(words(track.transcript.timeline!.superTau.taus.map((t) => t.text.string).join("")).length).toBe(words(trackOf(p, id).transcript.timeline!.superTau.taus.map((t) => t.text.string).join("")).length);
    expect(words(track.scene.timeline.superTau.taus.find((t) => t.id === struck.id)!.text.string)).toEqual(said);
    // un-struck, nothing disagrees with the recording
    const doc = structuredClone(out.doc);
    for (const s of doc.sequenceScenes!) for (const t of s.timeline.superTau.taus) if (t.id === struck.id) delete t.isBlocked;
    expect(notBefore(textProblems(doc), before, (d) => d).filter((d) => d.message.includes(track.scene.name ?? "?"))).toEqual([]);
  }, 60_000);
});
