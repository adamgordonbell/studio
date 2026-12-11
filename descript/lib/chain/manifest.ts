/**
 * lib/chain/manifest.ts — the audio-chain manifest for an episode.
 *
 * Reads the `[[chain]]` array from a per-episode `data.toml` (`$FST_CHAIN_DIR/<episode>/data.toml`): one
 * table per stage, naming the file each stage produced for each speaker. That
 * is the whole format — full paths, listed out. What the stages MEAN (what each
 * one fixes, destroys, and can no longer recover) is deliberately not recorded here.
 *
 * WHY A LIST AND NOT A CONVENTION. The stages share no root: `source` and
 * `normalize` sit in a local working folder, `gate` and `enhance` on a synced drive, and
 * Adobe's chunk intermediates somewhere else again. One episode shipped a master built
 * from a superseded gate run precisely because that intermediate belonged to no
 * convention and appeared on no list.
 *
 * TIMEBASE — the property that makes the stacked player work. Every pre-Descript
 * stage of one episode measures 8573.13 s to within 1.2 ms, so one playhead position
 * denotes the same instant in every lane and no per-lane mapping is needed.
 * Sample rate does differ (44.1k before Adobe, 48k after); nothing here cares,
 * since both the peak cache and the audition transcode resample. The `descript`
 * stage is the exception: an EDITED timeline, flagged so the client maps comp
 * time back to source time before seeking the lanes below it.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse as parseToml } from "smol-toml";

/** The folder holding one `<episode>/data.toml` per episode: FST_CHAIN_DIR. No default — it is
 *  wherever the episode drafts live on this machine. */
function chainDir(): string {
  const dir = process.env.FST_CHAIN_DIR?.trim();
  if (!dir) {
    throw new Error(
      "FST_CHAIN_DIR is not set. Point it at the folder that holds <episode>/data.toml " +
        "(each with [[chain]] tables) to use the /chain/<episode> view.",
    );
  }
  return abs(dir);
}

/** Speaker keys are whatever the tables use, minus the non-speaker fields. */
const NON_SPEAKER_KEYS = new Set(["stage", "project_id", "composition"]);

export interface ChainLane {
  stage: string;
  /** "host", "guest", or an extra capture like "mix". */
  speaker: string;
  path: string;
  missing: boolean;
}

export interface ChainStage {
  stage: string;
  /** True for `descript` — an edited timeline, not the shared source clock. */
  edited: boolean;
  lanes: ChainLane[];
}

export interface ChainManifest {
  episode: string;
  dataToml: string;
  /** Newest first: the top of the page is what the episode sounds like today. */
  stages: ChainStage[];
  projectId?: string;
  composition?: string;
}

/** Absolute already, but tolerate `~/` so a hand-edited manifest still works. */
function abs(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

/**
 * Load episode N's chain. Throws with an actionable message rather than
 * returning empty — a chain view of an episode with no manifest is not a
 * degraded view, it is a typo in the URL.
 */
export function loadChain(episode: string): ChainManifest {
  if (!/^\d+$/.test(episode)) throw new Error(`Bad episode number: ${episode}`);
  const dataToml = path.join(chainDir(), episode, "data.toml");
  if (!fs.existsSync(dataToml)) {
    throw new Error(`No data.toml for episode ${episode} (looked in ${dataToml})`);
  }

  const doc = parseToml(fs.readFileSync(dataToml, "utf8")) as Record<string, unknown>;
  const raw = doc.chain;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      `Episode ${episode}'s data.toml has no [[chain]] tables.\n` +
        `Add one per stage — stage name plus a full path per speaker. ` +
        `Example: [[chain]] stage = "source", host = "/abs/host.wav", guest = "/abs/guest.wav".`,
    );
  }

  let projectId: string | undefined;
  let composition: string | undefined;

  const stages: ChainStage[] = raw.map((entry) => {
    const t = entry as Record<string, unknown>;
    const stage = typeof t.stage === "string" || typeof t.stage === "number" ? String(t.stage) : "?";
    if (typeof t.project_id === "string") projectId = t.project_id;
    if (typeof t.composition === "string") composition = t.composition;

    const lanes: ChainLane[] = Object.entries(t)
      .filter(([k, v]) => !NON_SPEAKER_KEYS.has(k) && typeof v === "string")
      .map(([speaker, file]) => {
        const p = abs(file as string);
        return { stage, speaker, path: p, missing: !fs.existsSync(p) };
      });

    return { stage, edited: stage === "descript", lanes };
  });

  stages.reverse();
  return { episode, dataToml, stages, projectId, composition };
}

/** One lane's absolute path, or null when the manifest has no such lane. */
export function lanePath(m: ChainManifest, stage: string, speaker: string): string | null {
  return m.stages.find((s) => s.stage === stage)?.lanes.find((l) => l.speaker === speaker)?.path ?? null;
}
