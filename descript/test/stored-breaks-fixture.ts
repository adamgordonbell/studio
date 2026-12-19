/**
 * stored-breaks-fixture.ts — a project whose STORED sequence text is not what a full rebuild
 * would write, and a track silence whose undo's partial rebuild reaches that difference.
 * Shared by the undo exactness tests (undo-keeps-stored-breaks.test.ts and the ones after it).
 */
import { freshProject } from "./fst-commit-fuzz-util.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import type { Edit } from "../lib/store/types.js";
import type { FormattedWord, ResolvedProject } from "../lib/types.js";

export const fullRebuild = (p: ResolvedProject): ResolvedProject =>
  applyEdits(p, [{ type: "rebuildSequenceAlignment", sequenceMediaRefId: p.sequences[0].mediaRef.id, full: true } as Edit]);

export /**
 * The project: the fixture as the roll-up reads it, then one track clip given a paragraph
 * break inside its speaker's run that the stored sequence text does not have (the clip's text
 * changed under the sequence, as the older roll-up left it). And the silence: the word two on
 * from that break, close enough that the partial rebuild's span covers the break, with its cut
 * snapped outward to the track grid.
 */
function scenario() {
  const raw = freshProject();
  const p = fullRebuild(raw);
  const seqWords = p.sequences[0].formattedWords;
  for (const [ti, track] of p.tracks.entries()) {
    const ws = track.formattedWords;
    for (let i = 0; i + 3 < ws.length; i++) {
      const [w, mid, x, after] = [ws[i], ws[i + 1], ws[i + 2], ws[i + 3]];
      if (w.trailing !== " " || mid.trailing !== " " || x.trailing !== " ") continue;
      if (x.startTime - 0.5 > (w.startTime + w.endTime) / 2 || after.startTime - x.endTime < 0.15) continue;
      const tau = track.scene.timeline.superTau.taus.find((t) => {
        const a = t.audioSegment;
        return a?.mediaRefId && a.offset < w.startTime && a.offset + a.duration > after.endTime;
      });
      const pair = `${w.formatted} ${mid.formatted} ${x.formatted}`;
      if (!tau || tau.text.string.split(pair).length !== 2) continue;
      // the combined text runs w → mid on, one speaker, no break
      const k = seqWords.findIndex((s) => s.bare === w.bare && Math.abs(s.startTime - w.startTime) < 1e-3);
      const sp = (f: FormattedWord | undefined) => f?.speaker?.speakerId;
      if (k < 0 || seqWords[k].trailing !== " " || seqWords[k + 1]?.bare !== mid.bare || sp(seqWords[k + 1]) !== sp(seqWords[k])) continue;
      // the silence's cut must snap outward (silence on both sides of the word)
      const spec = { trackMediaRefId: track.mediaRef.id, s0: x.startTime, s1: x.endTime } as Parameters<typeof buildTrackRedactBatchEdits>[1][number];
      const spacer = (buildTrackRedactBatchEdits(p, [spec]).edits[0] as Extract<Edit, { type: "replaceTau" }>).newTaus?.find((n) => !n.mediaRefId);
      const d = spacer?.duration ?? 0;
      if (Math.abs(d * 10 - Math.round(d * 10)) > 1e-9 || Math.abs(d - (x.endTime - x.startTime)) < 1e-6) continue;

      const doc = structuredClone(p.doc);
      const t = doc.sequenceScenes?.flatMap((s) => s.timeline?.superTau?.taus ?? []).find((q) => q.id === tau.id) as typeof tau | undefined;
      if (!t) continue;
      t.text.string = tau.text.string.replace(pair, `${w.formatted}\n${mid.formatted} ${x.formatted}`);
      const p0 = resolveProject(doc);
      return { p0, ti, w, spec };
    }
  }
  throw new Error("no such stretch in the fixture");
}

