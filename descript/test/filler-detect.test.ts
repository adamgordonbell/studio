import { tilingTo } from "./tiling-fixture.js";
import { asSeq, asTrack } from "../lib/clock-types.js";
import { describe, expect, it } from "vitest";
import { trackLabel } from "../lib/labels";
import { detectFillers, othersAsPlayed, type TrackLabeling } from "../lib/filler-detect.js";
import type { TrackSeg } from "../lib/coordinate-clock.js";
import type { TileLabel } from "../lib/labels.js";
import { asTrackName } from "../lib/id-types";

// Synthetic single-track labelings exercising each confidence path of
// detectFillers: label-time sttOk verdicts (tile-v9), the voice-imprint rescue,
// the two-signal seam upgrade (with cut-face snapping), and the legacy
// wordConfidence fallback for pre-v9 labels and multi-word runs.

const W = (w: string, start: number, end: number, extra: Partial<Parameters<typeof trackLabel>[0]> = {}): TileLabel => trackLabel({
  kind: "word",
  w,
  start,
  end,
  startKind: "silence",
  endKind: "silence",
  startDb: 0,
  endDb: 0,
  ...extra,
});

const track = (labels: TileLabel[]): TrackLabeling[] => [{ speakerId: "spk", name: asTrackName("adam"), tiling: tilingTo(0, ...labels) }];

describe("detectFillers confidence paths", () => {
  it("sttOk=true → conf high, free category", () => {
    const [hit] = detectFillers(track([W("um", 10.0, 10.3, { sttOk: true })]));
    expect(hit.conf).toBe("high");
    expect(hit.category).toBe("free");
    expect(hit.confWhy).toBeUndefined();
  });

  it("sttOk=false without imprint → conf low, confWhy = label's sttWhy", () => {
    const [hit] = detectFillers(track([W("right", 20.0, 20.3, { sttOk: false, sttWhy: 'STT hears "write" not "right"' })]));
    expect(hit.conf).toBe("low");
    expect(hit.confWhy).toBe('STT hears "write" not "right"');
  });

  it("sttOk=false + imprintOk → rescued, confWhy carries both", () => {
    const [hit] = detectFillers(
      track([W("like", 30.0, 30.3, { sttOk: false, sttWhy: "spans 0 STT words (tile says 1)", imprint: 0.042, imprintOk: true })]),
    );
    expect(hit.conf).toBe("rescued");
    expect(hit.confWhy).toContain("imprint 0.042 vouches");
    expect(hit.confWhy).toContain("spans 0 STT words");
  });

  it("two-signal upgrade: near + imprintOk + refined dip → free/rescued, cut face snaps to the dip", () => {
    const [hit] = detectFillers(
      track([
        W("like", 40.0, 40.3, {
          sttOk: true,
          startDb: 15, // near tier on the raw edge…
          endDb: 2,
          imprint: 0.05,
          imprintOk: true,
          startR: 39.95, // …but the wide search found a true dip earlier
          startDbR: 1.5,
        }),
      ]),
    );
    expect(hit.category).toBe("free");
    expect(hit.conf).toBe("rescued");
    expect(hit.confWhy).toContain("two-signal upgrade");
    expect(hit.cutStart).toBe(39.95); // snapped to the refined dip
    expect(hit.startDb).toBe(1.5); // display shows the refined face
  });

  it("near hit WITHOUT imprint stays near — one signal is not enough", () => {
    const [hit] = detectFillers(track([W("like", 45.0, 45.3, { sttOk: true, startDb: 15, endDb: 2, startR: 44.95, startDbR: 1.5 })]));
    expect(hit.category).toBe("near");
    expect(hit.cutStart).toBe(45.0);
  });

  it("pre-v9 label (no sttOk) falls back to wordConfidence → high on a plausible tile", () => {
    const [hit] = detectFillers(track([W("uh", 60.0, 60.25)]));
    expect(hit.conf).toBe("high");
  });

  it("pre-v9 label (no sttOk) falls back to wordConfidence → low on a sliver tile", () => {
    const [hit] = detectFillers(track([W("uh", 70.0, 70.05)]));
    expect(hit.conf).toBe("low");
    expect(hit.confWhy).toContain("too short");
  });

  it("multi-word run ignores per-word sttOk (no per-run verdict exists)", () => {
    const [hit] = detectFillers(track([W("um", 50.0, 50.3, { sttOk: false }), W("um", 50.4, 50.7, { sttOk: false })]));
    expect(hit.text).toBe("um um");
    expect(hit.conf).toBe("high"); // whole-run wordConfidence: long enough, no stt map supplied
  });
});

// "Is the other speaker talking over it" is its own fact, apart from how clean the filler's
// edges are on its own track — and it is judged on what plays together, not on the two
// recordings at the same instant.
describe("detectFillers — the other speaker", () => {
  const two = (don: TileLabel[]): TrackLabeling[] => [
    { speakerId: "a", name: asTrackName("adam"), tiling: tilingTo(0, W("um", 10.0, 10.3, { sttOk: true })) },
    { speakerId: "d", name: asTrackName("don"), tiling: tilingTo(0, ...don) },
  ];
  const adamUm = (tracks: TrackLabeling[], opts = {}) => detectFillers(tracks, opts).find((h) => h.name === "adam")!;

  it("a filler under the other speaker keeps its own-track category and is flagged, not demoted", () => {
    const hit = adamUm(two([W("really", 10.1, 10.4)]));
    expect(hit.category).toBe("free"); // its own edges are clean
    expect(hit.otherTalking).toBe(true); // …but a cut would take don's word
    expect(hit.clean).toBe(false);
  });

  it("nobody talking over it → free and clean", () => {
    const hit = adamUm(two([W("really", 12.0, 12.4)]));
    expect(hit.otherTalking).toBe(false);
    expect(hit.clean).toBe(true);
  });

  it("a word wholly inside the run counts (not only one across an edge)", () => {
    const hit = adamUm(two([W("ok", 10.1, 10.2)]));
    expect(hit.otherTalking).toBe(true);
  });

  // a spread: don's track has a 2 s spacer at 5 s, so don's track 5+ plays 2 s later than adam's
  const ident: TrackSeg[] = [{ outStart: asSeq(0), refId: "a", srcStart: asTrack(0), srcEnd: asTrack(100), speed: 1 }];
  const donShifted: TrackSeg[] = [
    { outStart: asSeq(0), refId: "d", srcStart: asTrack(0), srcEnd: asTrack(5), speed: 1 },
    { outStart: asSeq(7), refId: "d", srcStart: asTrack(5), srcEnd: asTrack(100), speed: 1 },
  ];
  const clocks = new Map([[asTrackName("adam"), ident], [asTrackName("don"), donShifted]]);

  it("overlapping in the recordings but pulled apart by a spread → not under the other speaker", () => {
    const tracks = two([W("really", 10.1, 10.4)]); // plays at 12.1–12.4 now
    expect(adamUm(tracks).otherTalking).toBe(true); // the same-instant reading
    expect(adamUm(tracks, { othersOn: othersAsPlayed(tracks, clocks) }).otherTalking).toBe(false);
  });

  it("clear in the recordings but landed under the other speaker after a spread → flagged", () => {
    const tracks = two([W("really", 8.05, 8.25)]); // plays at 10.05–10.25 now
    expect(adamUm(tracks).otherTalking).toBe(false);
    expect(adamUm(tracks, { othersOn: othersAsPlayed(tracks, clocks) }).otherTalking).toBe(true);
  });
});

