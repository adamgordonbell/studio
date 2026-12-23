// Builds one test/fixtures/wav-export/<name>/ case for the app-proxy path (--source app-proxy): the MixTimeline cut to the clips that sound in
// [a,b), every chunk slice the render reads (decoded, f32), the asset chunk lists, and the matching
// slice of the app's export. Inputs: doc JSON, app WAV, cached MTS fragments + playlists.
// Usage: npx tsx scripts/wav-export-fixture.ts <doc.json> <app.wav> <comp> <a s> <b s> <outDir> <playlistDir>
// (doc.json = the createBackup doc; playlistDir holds playlist-<assetGuid>.json audio_playlist responses)
import fs from "node:fs";
import path from "node:path";
import { buildMixTimeline } from "../lib/mixdown";
import { renderMix, SAMPLE_RATE, type MediaSource, type ChunkInfo } from "../lib/audio/mixdown-render";
import { FragmentMedia, type SegmentFiles } from "../lib/audio/mixdown-media";
import { AUDIO_CACHE_DIR } from "../lib/audio-cache-dir";
import type { DescriptDocument } from "../lib/types";

async function main() {
  const [docPath, appWav, compName, a, b, outDir, playlistDir] = process.argv.slice(2);
  const doc = JSON.parse(fs.readFileSync(docPath, "utf8")) as DescriptDocument;
  const comp = doc.compositions.find((c) => c.name === compName);
  if (!comp) throw new Error(`no composition "${compName}"`);
  const tl = buildMixTimeline(doc, comp);
  const f0 = Math.round(Number(a) * SAMPLE_RATE), f1 = Math.round(Number(b) * SAMPLE_RATE);
  const providers = new Map<string, SegmentFiles>();
  const chunkLists: Record<string, ChunkInfo[]> = {};
  for (const t of tl.tracks) for (const c of t.clips) if (!providers.has(c.assetGuid)) {
    const root = path.join(AUDIO_CACHE_DIR, "mts", c.assetGuid);
    const dir = path.join(root, fs.readdirSync(root)[0]);
    const pl = JSON.parse(fs.readFileSync(path.join(playlistDir, `playlist-${c.assetGuid}.json`), "utf8"));
    const info = pl.fragment_starts.map((s: number, i: number) => ({ start: s / 1e6, duration: ((pl.fragment_starts[i + 1] ?? pl.end) - s) / 1e6 }));
    chunkLists[c.assetGuid] = info;
    providers.set(c.assetGuid, { count: info.length, startFrame: (i: number) => Math.floor(info[i].start * SAMPLE_RATE), chunkInfo: () => info, file: async (i: number) => path.join(dir, `${i}.mp4`) });
  }
  const inner = new FragmentMedia(providers);
  const reads: { assetGuid: string; chunk: number; from: number; count: number; file: string }[] = [];
  fs.mkdirSync(outDir, { recursive: true });
  const media: MediaSource = {
    chunks: (g) => inner.chunks(g),
    readChunk: async (g, i, from, count) => {
      // stored with 8 frames of margin each side, so a renderer off by a frame still finds its data
      const pad = 8;
      const wide = await inner.readChunk(g, i, from - pad, count + 2 * pad);
      const file = `read-${reads.length}.f32`;
      fs.writeFileSync(path.join(outDir, file), Buffer.from(wide.buffer));
      reads.push({ assetGuid: g, chunk: i, from: from - pad, count: count + 2 * pad, file });
      return wide.slice(pad, pad + count);
    },
  };
  const pcm: Int16Array[] = [];
  await renderMix(tl, media, { f0, f1, schedule: "app-chunks", onWindow: (p) => { pcm.push(p); } });
  // keep only clips whose asset+chunk were read (the renderer skips the rest anyway)
  const buf = fs.readFileSync(appWav);
  const dataAt = buf.indexOf("data") + 8;
  fs.writeFileSync(path.join(outDir, "app-export.s16"), buf.subarray(dataAt + f0 * 2, dataAt + f1 * 2));
  const keep = { ...tl, tracks: tl.tracks.map((t) => ({ ...t, clips: t.clips.filter((c) => c.offset < (f1 / SAMPLE_RATE) + 1 && c.offset + c.duration > f0 / SAMPLE_RATE - 1) })) };
  const usedAssets = new Set(keep.tracks.flatMap((t) => t.clips.map((c) => c.assetGuid)));
  const lists = Object.fromEntries(Object.entries(chunkLists).filter(([k]) => usedAssets.has(k)));
  fs.writeFileSync(path.join(outDir, "case.json"), JSON.stringify({ f0, f1, timeline: keep, chunks: lists, reads }));
  const ours = Int16Array.from(pcm.flatMap((p) => [...p]));
  const app = new Int16Array(buf.buffer.slice(buf.byteOffset + dataAt + f0 * 2, buf.byteOffset + dataAt + f1 * 2));
  let nz = 0, mx = 0;
  for (let k = 0; k < app.length; k++) { const d = Math.abs(app[k] - ours[k]); if (d) nz++; mx = Math.max(mx, d); }
  console.log(f0, f1, "reads", reads.length, "clips", keep.tracks.map((t) => t.clips.length), "diff", nz, "max", mx);
}
void main();
