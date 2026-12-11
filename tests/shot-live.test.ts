import { describe, expect, it } from "vitest";
import { foldShotSyncs, stampLiveShots } from "../src/compiler/shot-sync";
import type { Phrase } from "../src/types/timeline";
import { VERB_REGISTRY } from "../src/verb-registry";

const anchor = { kind: "index", index: 1 } as never;

describe("shot clock=live", () => {
  it("parses clock=live and focus=, and refuses another clock", () => {
    expect(
      VERB_REGISTRY.shot.toAction(anchor, { _target: "host/guest", clock: "live", pos: "region:guest" }),
    ).toMatchObject({
      live: true,
    });
    expect(VERB_REGISTRY.shot.toAction(anchor, { _target: "x", focus: "40% 30%" })).toMatchObject({ focus: "40% 30%" });
    expect(() => VERB_REGISTRY.shot.toAction(anchor, { _target: "x", clock: "wall" })).toThrow(/clock= takes live/);
  });

  it("runs on the composition's clock from where it starts, crops to the face, and refuses a cut VIDEO", () => {
    const shot = { verb: "shot", anchor: 1, src: "guest.mp4", live: true } as never;
    const phrases = [{ startMs: 0, anchors: [{ index: 1, startMs: 4200 }], actions: [shot] }] as unknown as Phrase[];
    foldShotSyncs(phrases);
    expect((shot as { sync: unknown }).sync).toEqual([{ atMs: 0, srcMs: 4200 }]);
    const faces = [{ timeMs: 0, faces: [{ x: 0.5, y: 0.2, width: 0.2, height: 0.3 }] }] as never;
    stampLiveShots(phrases, "/p", [{ src: "guest.mp4", faces }]);
    expect((shot as { focus: string }).focus).toBe("60.0% 35.0%");
    expect(() => {
      stampLiveShots(phrases, "/p", [{ src: "guest.mp4", edits: "e.msm" }]);
    }).toThrow(/edits=/);
  });
});
