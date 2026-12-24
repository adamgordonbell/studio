#!/usr/bin/env tsx
/**
 * add-narration.ts — voice a composition's text-only narration with Descript's own AI speaker.
 *
 *   descript add-narration <project> --comp <name> [--voice <name|id>] [--model <tts model>]
 *                          [--limit N] [--dry-run]
 *
 * After `descript build --skip-narration` the draft's narration paragraphs sit in the composition
 * as text-only taus (no audioSegment). This generates each one through the same job the app's
 * "Convert to audio" runs — POST /projects/{id}/overdub {text, voice_id, tau_id}, poll
 * GET /projects/{id}/overdub/{task} until done — and writes the result the way the app does
 * (lib/overdub.ts): an `overdub` MediaRef for the server-made wav, a transcript scene for it, and
 * the tau pointed at it with `overdubInfo`, so in the app the line is a native AI-speaker clip:
 * edit a word there and regenerate works. Nothing is uploaded; the audio is generated server-side.
 *
 *   --voice   an AI voice by name or backend id (default: the project's AI voice if it has one,
 *             else the account voice named "Narrator" — the user's own clone — from GET /users/me/voices)
 *   --model   tts_model to request (the app sends its ElevenLabs model flag; omitted = server default)
 *   --limit   only the first N narration taus (try one before the lot)
 *   --dry-run list the taus and the voice; no jobs, no save
 *
 * A rebuilt composition reuses an existing overdub ref whose words equal the line's text in the
 * same voice, so re-running after a draft edit only pays for the paragraphs that changed.
 * Quote script clips (`[Speaker] text`) are tape the build couldn't place; they are left alone.
 *
 * A bare paragraph that has a recording (an unlabelled sequence in data.toml) needs none of this:
 * `descript apply` puts the recording in.
 *
 * Live edit: the save goes through ProjectStore's gate. Try it on `descript clone` first.
 */

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { commandFlags, GATE_FLAGS, numFlag, orFlagExit } from "./flags.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { cname } from "../lib/pick-comp.js";
import { api, ensureFreshJwt, ApiError, downloadMediaArtifact } from "../lib/descript-api.js";
import { textClips, ensureAiVoice, findExistingOverdub, generatedAudio, attachOverdub, type OverdubAsset, type GeneratedWord } from "../lib/overdub.js";
import type { Tau } from "../lib/types.js";
import { finishLiveEdit } from "./live-edit.js";
import { openLive } from "./open-live.js";
import { EXIT, runMain } from "./exit.js";

const USAGE = "Usage: descript add-narration <project> --comp <name> [--voice <name|id>] [--model <tts model>] [--limit N] [--dry-run]";

interface AccountVoice { id: string; name: string; is_public: boolean; owner_name?: string; consent_status?: string }
interface TaskResult {
  multilingual_alignment?: GeneratedWord[];
  alignment?: unknown;
  imputation_audio_asset_id?: string;
  imputation_audio_artifact_id?: string;
  error_type?: string;
  provider?: string;
  model?: string;
}
interface TaskState { id: string; state: string; result?: TaskResult }
interface Artifact { id: string; size?: number; md5?: string; status?: string; file_extension?: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function pickVoice(jwt: string, want: string | undefined, docVoices: { name: string; backendVoiceId?: string }[]): Promise<{ name: string; backendVoiceId: string }> {
  // 1. a voice already in the document (the UI's "Add AI speaker to project")
  const inDoc = docVoices.flatMap(({ name, backendVoiceId }) => (backendVoiceId ? [{ name, backendVoiceId }] : []));
  if (!want && inDoc.length === 1) return inDoc[0];
  const byDoc = want && inDoc.find((v) => v.name.toLowerCase() === want.toLowerCase() || v.backendVoiceId === want);
  if (byDoc) return byDoc;
  // 2. the account's voices (stock + clones), by name or id
  const all = await api<AccountVoice[]>("GET", "/users/me/voices", null, jwt);
  const name = want ?? "Narrator";
  const hit =
    all.find((v) => v.id === name) ??
    all.find((v) => !v.is_public && v.name.toLowerCase() === name.toLowerCase()) ??
    all.find((v) => v.name.toLowerCase() === name.toLowerCase());
  if (!hit) {
    const mine = all.filter((v) => !v.is_public).map((v) => v.name).join(", ");
    throw new Error(`no voice "${name}" on this account. Your voices: ${mine || "(none)"}; stock voices: ${all.filter((v) => v.is_public).length}`);
  }
  return { name: hit.name, backendVoiceId: hit.id };
}

async function generate(jwt: () => string, projectId: string, tau: Tau, voiceId: string, model: string | undefined): Promise<{ taskId: string; result: TaskResult }> {
  const text = tau.text.string.replace(/\s+$/, "");
  const body: Record<string, unknown> = { text, voice_id: voiceId, tau_id: tau.id, ...(model ? { tts_model: model } : {}) };
  const created = await api<TaskState>("POST", `/projects/${projectId}/overdub`, body, jwt());
  // The app polls every 5 s for the first 25 polls, then every 30 s; a 429 is "hold", a 502 "still running".
  for (let i = 0; i < 60; i++) {
    await sleep(i < 25 ? 4000 : 20000);
    let s: TaskState;
    try {
      s = await api<TaskState>("GET", `/projects/${projectId}/overdub/${created.id}`, null, jwt());
    } catch (e) {
      const st = (e as ApiError).status;
      if (st === 429 || st === 502) continue;
      throw e;
    }
    if (s.state === "done" && s.result) {
      if (s.result.error_type) throw new Error(`task ${created.id}: ${s.result.error_type}`);
      return { taskId: created.id, result: s.result };
    }
    if (s.state === "error") throw new Error(`task ${created.id} failed: ${JSON.stringify(s.result ?? s).slice(0, 300)}`);
  }
  throw new Error(`task ${created.id}: gave up waiting`);
}

async function fetchAsset(jwt: () => string, projectId: string, result: TaskResult): Promise<OverdubAsset> {
  const { assetGuid, artifactGuid } = generatedAudio(result);
  const listing = await api<{ data: Artifact[] } | Artifact[]>("GET", `/projects/${projectId}/media_assets/${assetGuid}/artifacts`, null, jwt());
  const artifacts = Array.isArray(listing) ? listing : listing.data;
  const art = artifacts.find((a) => a.id === artifactGuid) ?? artifacts[0];
  const file = await downloadMediaArtifact(jwt(), projectId, assetGuid, { type: "audio", quality: "original" });
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "quiet", "-print_format", "json", "-show_streams", file], { encoding: "utf-8" })) as {
    streams?: { codec_type?: string; channels?: number; duration?: string; sample_rate?: string }[];
  };
  const audio = probe.streams?.find((s) => s.codec_type === "audio");
  if (!audio?.duration) throw new Error(`downloaded overdub ${assetGuid} has no audio stream`);
  const words = result.multilingual_alignment ?? [];
  return {
    assetGuid,
    artifactGuid,
    size: art?.size ?? 0,
    md5: art?.md5 ?? "",
    duration: Number(audio.duration),
    sampleRate: Number(audio.sample_rate ?? 44100),
    channelCount: audio.channels ?? 1,
    words,
  };
}

async function main(): Promise<void> {
  const { positional, options } = commandFlags("add-narration", { values: ["comp", "voice", "model", "limit"], booleans: ["dry-run", ...GATE_FLAGS] });
  const [input] = positional;
  if (!input) {
    console.error(USAGE);
    process.exit(EXIT.error);
  }
  const dryRun = "dry-run" in options;
  const limit = orFlagExit(() => numFlag(options, "limit", { min: 1, int: true })) ?? Infinity;

  const { jwt: jwt0, projectId } = await resolveProjectId(input);
  let jwt = jwt0;
  const fresh = () => (jwt = ensureFreshJwt(jwt));
  console.log(dryRun ? "\n2. Fetching project (dry run — read-only)..." : "\n2. Fetching project...");
  const { store, project, projectInfo, target: { rc, voice } } = await openLive(jwt, projectId, {
    apply: !dryRun,
    resolve: async (p, { name }) => {
      const found = compositionOrExit(p.compositions, options.comp, name);
      const some = textClips(found.taus).narration.length > 0;
      return { rc: found, voice: some ? await pickVoice(fresh(), options.voice, p.doc.voices as { name: string; backendVoiceId?: string }[]) : undefined };
    },
  });
  console.log(`   Project: "${projectInfo.name}"`);
  const compName = cname(rc);
  const doc = project.doc;

  const { narration: targets, labelled } = textClips(rc.taus);
  console.log(`   Composition: "${compName}" — ${rc.taus.length} taus, ${targets.length} text-only narration`);
  if (labelled.length > 0) {
    console.log(`   ${labelled.length} text clip(s) NOT voiced: each starts with a [label], which is how the build writes a quote it could not place.`);
    console.log(`   Any that is narration: take the bracket out of its text and run this again.`);
    for (const t of labelled) console.log(`     ${JSON.stringify(t.text.string.trim().slice(0, 80))}`);
  }
  if (!voice) {
    store.discard(projectId);
    console.log("   Nothing to voice.");
    return;
  }

  console.log("\n3. Voice...");
  console.log(`   ${voice.name} (${voice.backendVoiceId})${options.model ? `, model ${options.model}` : ""}`);

  const todo = targets.slice(0, limit);
  const speakerId = ensureAiVoice(doc, { id: crypto.randomUUID(), name: voice.name, backendVoiceId: voice.backendVoiceId });

  console.log(dryRun ? `\n4. ${todo.length} line(s) to voice...` : `\n4. Generating ${todo.length} line(s)...`);
  let generated = 0, reused = 0, failed = 0, unvoiced = 0;
  const CONCURRENCY = 4;
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const idx = next++;
      const tau = todo[idx];
      const label = `[${idx + 1}/${todo.length}] ${JSON.stringify(tau.text.string.trim().slice(0, 60))}`;
      try {
        const reuse = findExistingOverdub(doc, tau.text.string, speakerId);
        if (reuse) {
          const words = (reuse.voiceover?.metadata?.alignment ?? []) as unknown as GeneratedWord[];
          attachOverdub(doc, tau, {
            job: { taskId: "reused", requestedText: tau.text.string.trim(), backendVoiceId: voice.backendVoiceId },
            asset: { assetGuid: reuse.assetGuid, artifactGuid: "", size: 0, md5: "", duration: reuse.audio.duration, sampleRate: 44100, channelCount: 1, words },
            speakerId,
            mintId: () => crypto.randomUUID(),
            reuse,
          });
          reused++;
          console.log(`   ${label} — reused existing generation`);
          continue;
        }
        if (dryRun) {
          unvoiced++;
          console.log(`   ${label} — would be generated`);
          continue;
        }
        const { taskId, result } = await generate(fresh, projectId, tau, voice.backendVoiceId, options.model);
        const asset = await fetchAsset(fresh, projectId, result);
        attachOverdub(doc, tau, {
          job: { taskId, requestedText: tau.text.string.trim(), backendVoiceId: voice.backendVoiceId },
          asset,
          speakerId,
          mintId: () => crypto.randomUUID(),
        });
        generated++;
        console.log(`   ${label} — ${asset.duration.toFixed(2)}s, ${asset.words.length} words (${result.model ?? result.provider ?? "?"})`);
      } catch (e) {
        failed++;
        console.log(`   ${label} — FAILED: ${(e as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, worker));
  console.log(dryRun ? `   ${unvoiced} would be generated (the save gate below does not see them), ${reused} reused` : `   generated ${generated}, reused ${reused}, failed ${failed}`);
  if (!dryRun && generated + reused === 0) {
    store.discard(projectId);
    console.error("Nothing to save.");
    process.exit(EXIT.error);
  }

  if (!(await finishLiveEdit({ store, projectId, project, apply: !dryRun, step: 5, toSave: "run without --dry-run to generate and save", inPlace: [`${generated + reused} line(s) of "${options.comp}" are spoken now`] }))) return;
  const silent = textClips(rc.taus).narration.length;
  console.log(`\n--- add-narration complete --- ${generated} generated, ${reused} reused, ${failed} failed, ${silent} still silent`);
  if (failed > 0) process.exit(EXIT.partial);
}

runMain(main);
