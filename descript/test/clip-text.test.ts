/** Every text the store writes for a span is the words the app finds there, by the app's own slice and pairing. */
import { asRef } from "../lib/clock-types.js";
import { describe, expect, it } from "vitest";
import { textProblem } from "../lib/app-clips.js";
import { PLAYING_SCENES, documentScenes } from "../lib/doc-scenes.js";
import { holdsRecordedText } from "../lib/coordinate-clock.js";
import { resolveProject } from "../lib/resolve-project.js";
import { carveSource, carveText } from "../lib/store/carve.js";
import { mediaWords, spanText } from "../lib/store/clip-text.js";
import { FIXTURES } from "./edit-table-fixtures.js";

/** Repeatable numbers in [0, 1). */
function numbers(seed: number): () => number {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
}

describe.each(Object.entries(FIXTURES))("%s", (_, make) => {
  const project = resolveProject(make());
  const alignmentOf = (id: string) => project.mediaRefById.get(id)?.voiceover?.metadata?.alignment ?? [];
  const next = numbers(7);

  it("a piece of a clip, inside it or past its ends", () => {
    let pieces = 0;
    for (const kind of [...PLAYING_SCENES, "track"] as const) {
      for (const { scene, taus } of documentScenes(project.doc, [kind])) {
        for (const tau of taus) {
          if (!holdsRecordedText(tau)) continue;
          const { mediaRefId, offset, duration } = tau.audioSegment;
          const from = carveSource(project, { on: kind === "track" ? "track" : "comp", id: scene.id }, tau);
          for (let i = 0; i < 20; i++) {
            const start = Math.max(0, offset - 1 + next() * duration), length = 0.05 + next() * duration;
            const [text] = carveText(from, tau, [{ mediaRefId, offset: asRef(start), duration: length }]);
            expect(textProblem(text, alignmentOf(mediaRefId!), start, length), `${kind} ${tau.id} ${start}+${length}`).toBeUndefined();
            pieces++;
          }
        }
      }
    }
    expect(pieces).toBeGreaterThan(50);
  });

  it("a new clip of a sequence or a recording", () => {
    for (const [id, ref] of project.mediaRefById) {
      if (!ref.voiceover?.metadata?.alignment?.length) continue;
      for (let i = 0; i < 40; i++) {
        const start = next() * (ref.audio?.duration ?? 10), length = 0.05 + next() * 8;
        const text = spanText(mediaWords(project, id), asRef(start), length);
        expect(textProblem(text, alignmentOf(id), start, length), `${id} ${start}+${length}`).toBeUndefined();
      }
    }
  });
});
