/**
 * mts.ts — the audio proxy Descript's WAV export actually renders from.
 *
 * The app's export does not read the uploaded media. For each asset it POSTs
 *   /mts/{projectId}/asset/{assetGuid}/audio_playlist
 *     { accept_codecs: ["aac","flac"], effects: [], format: "mp4", sample_rate: 48000, mode: "export" }
 * (bundle 24540, the "mts-audio" dataRef) and fetches `${url}?${params}&start=<µs>&end=<µs>` per
 * fragment: AAC-LC mono 48 kHz fMP4, 10 s each (`segment_length=10000000`). See docs/wav-export.md.
 *
 * Read-only: one POST that mints signed URLs, then GETs. Segments are cached on disk under
 * AUDIO_CACHE_DIR/mts/<assetGuid>/<source file>/<i>.mp4 — the proxy of a given source file
 * never changes, so a re-run downloads nothing.
 */

import fs from "node:fs";
import path from "node:path";
import { api } from "./transport.js";
import { AUDIO_CACHE_DIR, noteCacheUse } from "../audio-cache-dir.js";

export interface AudioPlaylist {
  url: string;
  params: string;
  /** µs */
  end: number;
  expiry: number;
  /** µs */
  fragment_starts: number[];
}

export const EXPORT_PLAYLIST_REQUEST = {
  accept_codecs: ["aac", "flac"],
  effects: [],
  format: "mp4",
  sample_rate: 48000,
  mode: "export",
} as const;

export async function fetchAudioPlaylist(jwt: string, projectId: string, assetGuid: string): Promise<AudioPlaylist> {
  return api<AudioPlaylist>("POST", `/mts/${projectId}/asset/${assetGuid}/audio_playlist`, EXPORT_PLAYLIST_REQUEST, jwt);
}

/** The proxied source file's object name (the cache key's second half). */
export function playlistSourceKey(p: AudioPlaylist): string {
  const inner = new URLSearchParams(p.params).get("url") ?? "";
  const m = inner.match(/\/([0-9a-f-]{36})\.[a-z0-9]+(\?|$)/i);
  const codec = new URLSearchParams(p.params).get("codec") ?? "aac";
  return `${m ? m[1] : "unknown"}-${codec}`;
}

export function fragmentUrl(p: AudioPlaylist, i: number): string {
  const s = p.fragment_starts[i];
  const e = p.fragment_starts[i + 1] ?? p.end;
  return `${p.url}?${p.params}&start=${s}&end=${e}`;
}

/** Hands out cached segment files for one asset, downloading on first use. */
export class MtsSegments {
  readonly dir: string;
  constructor(readonly assetGuid: string, readonly playlist: AudioPlaylist, cacheRoot = path.join(AUDIO_CACHE_DIR, "mts")) {
    this.dir = path.join(cacheRoot, assetGuid, playlistSourceKey(playlist));
  }

  get count(): number {
    return this.playlist.fragment_starts.length;
  }

  /** first media frame of fragment i (app: floor(start · sr)) */
  startFrame(i: number, sr = 48000): number {
    return Math.floor((this.playlist.fragment_starts[i] / 1e6) * sr);
  }

  /** fragments as the app's loader lists them: start + duration, seconds */
  chunkInfo(): { start: number; duration: number }[] {
    const f = this.playlist.fragment_starts;
    return f.map((s, i) => ({ start: s / 1e6, duration: ((f[i + 1] ?? this.playlist.end) - s) / 1e6 }));
  }

  async file(i: number): Promise<string> {
    const f = path.join(this.dir, `${i}.mp4`);
    if (fs.existsSync(f)) {
      noteCacheUse(f);
      return f;
    }
    fs.mkdirSync(this.dir, { recursive: true });
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(fragmentUrl(this.playlist, i));
        if (!res.ok) throw new Error(`MTS fragment ${i} of ${this.assetGuid}: HTTP ${res.status}`);
        const b = Buffer.from(await res.arrayBuffer());
        const tmp = `${f}.partial`;
        fs.writeFileSync(tmp, b);
        fs.renameSync(tmp, f);
        return f;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
    throw lastErr;
  }
}
