/**
 * original-media.ts — the uploaded recordings a mix reads, on this disk.
 *
 *   in      a project and the assets a mix needs
 *   out     the recordings as 48 kHz mono, downloaded and converted once each; the speech of a stretch
 *   owns    fetching them, and saying so
 *   not     the conversion (lib/audio/mixdown-media.ts), the mix (lib/audio/mixdown-render.ts)
 */
import { OriginalMedia, prepareOriginal } from "../lib/audio/mixdown-media.js";
import { renderMix, SAMPLE_RATE } from "../lib/audio/mixdown-render.js";
import type { Listen } from "../lib/bar-score-plan.js";
import { downloadMediaArtifact, ensureFreshJwt } from "../lib/descript-api.js";
import { buildMixTimeline, type MixTimeline } from "../lib/mixdown.js";
import { requireComposition } from "../lib/pick-comp.js";
import { orRefused } from "../lib/refused.js";

export const assetsOf = (...timelines: MixTimeline[]): string[] => [...new Set(timelines.flatMap((tl) => tl.tracks.flatMap((t) => t.clips.map((c) => c.assetGuid))))];

export class Originals {
  private readonly paths = new Map<string, string>();
  constructor(private jwt: string, private readonly projectId: string, private readonly say: (line: string) => void = () => {}) {}

  /** The recordings, open: the caller closes them. */
  async open(assets: readonly string[]): Promise<OriginalMedia> {
    for (const a of assets) {
      if (this.paths.has(a)) continue;
      this.jwt = ensureFreshJwt(this.jwt);
      const prep = await prepareOriginal(await downloadMediaArtifact(this.jwt, this.projectId, a, { type: "audio", quality: "original" }), SAMPLE_RATE);
      this.say(`   ${a.slice(0, 8)}  ${prep.converted ? `converted: ${prep.converted.how}` : "48 kHz mono PCM WAV, read in place"}`);
      this.paths.set(a, prep.path);
    }
    return new OriginalMedia(new Map(this.paths), SAMPLE_RATE);
  }

  /** The speech of a stretch of a composition, as `export-wav` would mix it, without the music. */
  readonly listen: Listen = async (project, comp, from, to) => {
    const tl = orRefused(() => buildMixTimeline(project.doc, requireComposition(project.compositions, comp).composition, { speechOnly: true })), media = await this.open(assetsOf(tl));
    const f0 = Math.round(from * SAMPLE_RATE), out = new Float32Array(Math.max(0, Math.round(to * SAMPLE_RATE) - f0));
    try {
      await renderMix(tl, media, { f0, f1: f0 + out.length, onWindow: (pcm, a) => { for (let i = 0; i < pcm.length; i++) out[a - f0 + i] = pcm[i] / 32768; } });
    } finally {
      media.close();
    }
    return out;
  };
}
