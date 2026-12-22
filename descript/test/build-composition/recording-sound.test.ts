/** What an edge is compared with: every track of the recording its clip plays, each on its own clock,
 *  and nothing of another recording. */
import { describe, expect, it, vi } from "vitest";
import { layRecordings, type TrackRead } from "../../cli/edge-sources.js";
import type { RecordingSound } from "../../lib/build/edge-inputs.js";
import { placeEdges } from "../../lib/build/place-edges.js";
import { recordingSound } from "../../lib/build/recording-sound.js";
import { asTrack } from "../../lib/clock-types.js";
import type { TileLabel } from "../../lib/labels.js";
import type { ResolvedProject, ResolvedTrack } from "../../lib/types.js";
import { audioClip } from "./clip-fixture.js";

vi.spyOn(console, "log").mockImplementation(() => {});

/** A track of 100 s that starts to play at `shift`, tiled with the words given and silence. */
function track(speakerId: string, words: [from: number, to: number][], shift = 0): { t: ResolvedTrack; read: TrackRead } {
  const spacer = shift ? [{ id: "gap", audioSegment: { offset: 0, duration: shift } }] : [];
  const t = { mediaRef: { id: `rec-${speakerId}` }, scene: { timeline: { superTau: { taus: [...spacer, { id: "a", audioSegment: { mediaRefId: "r", offset: 0, duration: 100 } }] } } } } as unknown as ResolvedTrack;
  const tile = (kind: TileLabel["kind"], a: number, b: number) => ({ kind, w: "", start: asTrack(a), end: asTrack(b) }) as TileLabel;
  const edges = [0, ...words.flat(), 100];
  const tiles = edges.slice(1).map((to, i) => tile(i % 2 ? "word" : "silence", edges[i], to));
  return { t, read: { speakerId, tiles } };
}

function lay(recordings: Record<string, ReturnType<typeof track>[]>): Map<string, RecordingSound> {
  const all = Object.values(recordings).flat();
  const project = { tracks: all.map((x) => x.t), sequences: Object.entries(recordings).map(([id, ts]) => ({ mediaRef: { id }, tracks: ts.map((x) => x.t) })) } as unknown as ResolvedProject;
  return layRecordings(project, new Set(Object.keys(recordings)), new Map(all.map((x) => [x.t, x.read])));
}
const ends = (recordings: Map<string, RecordingSound>, ...clips: Parameters<typeof audioClip>[]) =>
  placeEdges(clips.map((c) => audioClip(...c)), { recordings }).clips.map((c) => c.kind === "audio" && Math.round((c.offset + c.duration) * 1e6) / 1e6);

describe("an edge is compared with the recording its clip plays", () => {
  it("a word at the same time in another recording does not stop a pause", () => {
    const interview = [track("sam", [[1, 2], [3.5, 4]]), track("pat", [[8, 9]])];
    expect(ends(lay({ tape: interview, narration: [track("nora", [[2.4, 3]])] }), [1, 2])).toEqual([3.5]);
    // the same word on a track of the same recording does
    expect(ends(lay({ tape: [...interview, track("nora", [[2.4, 3]])] }), [1, 2])).toEqual([2.4]);
  });

  it("a voice in two recordings is placed in each by its words there", () => {
    const both = lay({ tape: [track("sam", [[1, 2], [3, 4]])], narration: [track("sam", [[1.1, 2.1], [2.6, 4]])] });
    expect(ends(both, [1, 2], [1.1, 2.1, { mediaRefId: "narration" }])).toEqual([3, 2.6]);
  });
});

describe("a voice with two tracks in one recording", () => {
  it("has the words of both", () => {
    const sounds = lay({ tape: [track("sam", [[1, 2], [7, 8]]), track("sam", [[4, 5]])] });
    expect(sounds.get("tape")!.voices.get("sam")!.words).toEqual([{ s: 1, e: 2, tail: 4 }, { s: 4, e: 5, tail: 7 }, { s: 7, e: 8, tail: 100 }]);
  });

  it("each on its own clock", () => {
    const sounds = lay({ tape: [track("sam", [[1, 2]]), track("sam", [[1, 2]], 10)] });
    expect(sounds.get("tape")!.voices.get("sam")!.words!.map((w) => w.s)).toEqual([1, 11]);
  });

  it("is as loud as the louder, and quiet under the noisier one's floor", () => {
    const level = (threshold: number, ...rms: number[]) => ({ hz: 100, threshold, rms: Float64Array.from(rms) });
    const { voices } = recordingSound([{ speakerId: "sam", level: level(0.01, 0.2, 0, 0) }, { speakerId: "sam", level: level(0.02, 0.1, 0.3) }]);
    expect(voices.get("sam")!.level).toEqual(level(0.02, 0.2, 0.3, 0));
  });
});
