// Motion Script — init
// Takes a video file, transcribes with Whisper, calls Claude to draft script.md
// Exports reusable functions; also works as CLI entry point.

import {
  readFileSync,
  writeFileSync,
  copyFileSync,
  mkdirSync,
  existsSync,
  rmSync,
  readdirSync,
  renameSync,
  statSync,
} from "node:fs";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { EditMap } from "./edit-map.js";
import { cacheGet, cachePut, pictureHash, videoHash } from "../lib/cache.js";
import type { TranscriptCaption } from "./resolve";
import { getOutDir } from "../paths";
import { resolveMedia, scriptFor } from "../project";
import { keepFacesSidecar, restoreFacesSidecar } from "../sidecars";
import { estimate } from "../lib/estimate";
import { loadEnvForCli } from "../env";
import { venvPythonOrExit } from "../lib/python";

/**
 * Run Whisper transcription on a video file.
 * Checks global cache first (~/.cache/studio/whisper/{videoHash}.json).
 * Returns path to source-transcript.json in the output dir.
 */
export async function whisperTranscribe(videoPath: string, outDir: string): Promise<string> {
  mkdirSync(outDir, { recursive: true });
  const absVideo = path.resolve(videoPath);
  const sourceTranscriptPath = path.join(outDir, "source-transcript.json");
  const transcriptPath = path.join(outDir, "transcript.json");

  // Sidecar records which video the local transcript came from, so a new host
  // (re-cut, re-encoded, enhanced) never inherits the old one's transcript.
  const hash = videoHash(absVideo);
  const hashPath = path.join(outDir, "source-transcript.videohash");
  const localHash = existsSync(hashPath) ? readFileSync(hashPath, "utf-8").trim() : undefined;
  if (existsSync(sourceTranscriptPath) && localHash && localHash !== hash) {
    const stale = path.join(outDir, `source-transcript.${localHash.slice(0, 8)}.json`);
    renameSync(sourceTranscriptPath, stale);
    if (existsSync(transcriptPath)) rmSync(transcriptPath);
    console.log(`Video changed since last transcript; moved old one to ${stale}`);
  }

  // Check global cache first
  const cached = cacheGet("whisper", `${hash}.json`);
  if (cached) {
    if (!existsSync(sourceTranscriptPath)) {
      copyFileSync(cached, sourceTranscriptPath);
      console.log(`Whisper cache hit, copied to ${sourceTranscriptPath}`);
    } else {
      console.log(`Source transcript exists, skipping Whisper: ${sourceTranscriptPath}`);
    }
    writeFileSync(hashPath, hash);
    return sourceTranscriptPath;
  }

  // Local file already exists (same video, or a pre-sidecar transcript we adopt as-is)
  if (existsSync(sourceTranscriptPath)) {
    if (!localHash) console.log(`Adopting unverified transcript for this video (no ${path.basename(hashPath)})`);
    console.log(`Source transcript exists, skipping Whisper: ${sourceTranscriptPath}`);
    // Populate cache for future use
    cachePut("whisper", `${hash}.json`, sourceTranscriptPath);
    writeFileSync(hashPath, hash);
    return sourceTranscriptPath;
  }

  // Legacy: transcript.json exists but no source-transcript.json
  if (existsSync(transcriptPath)) {
    console.log(`Legacy transcript found, copying to source-transcript.json`);
    copyFileSync(transcriptPath, sourceTranscriptPath);
    cachePut("whisper", `${hash}.json`, sourceTranscriptPath);
    writeFileSync(hashPath, hash);
    return sourceTranscriptPath;
  }

  // Transcribe via Groq Whisper API
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error("GROQ_API_KEY environment variable is required for Whisper transcription");
  }

  const projectDir = path.dirname(absVideo);
  const tempDir = path.join(projectDir, "temp");
  mkdirSync(tempDir, { recursive: true });
  const mp3Path = path.join(tempDir, "audio.mp3");

  console.log("Extracting audio (mono mp3 32kbps)...");
  execSync(`ffmpeg -i "${absVideo}" -ar 16000 -ac 1 -b:a 32k "${mp3Path}" -y`, {
    stdio: ["ignore", "ignore", "ignore"],
  });

  console.log("Transcribing with Groq Whisper API...");
  const formData = new FormData();
  const audioBuffer = readFileSync(mp3Path);
  formData.append("file", new Blob([audioBuffer]), "audio.mp3");
  formData.append("model", "whisper-large-v3-turbo");
  formData.append("response_format", "verbose_json");
  formData.append("timestamp_granularities[]", "word");
  formData.append("language", "en");
  formData.append("temperature", "0");

  const response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: formData,
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Groq API error ${response.status}: ${errText}`);
  }

  const result = (await response.json()) as { words: { word: string; start: number; end: number }[] };

  const captions: TranscriptCaption[] = result.words.map((w, i) => ({
    text: i === 0 ? w.word : " " + w.word,
    startMs: Math.round(w.start * 1000),
    endMs: Math.round(w.end * 1000),
    timestampMs: Math.round(w.start * 1000),
    confidence: 1.0,
  }));

  writeFileSync(sourceTranscriptPath, JSON.stringify(captions, null, 2));
  console.log(`Wrote source transcript: ${sourceTranscriptPath}`);

  // Cache for next time
  cachePut("whisper", `${hash}.json`, sourceTranscriptPath);
  writeFileSync(hashPath, hash);

  // Clean up temp
  rmSync(tempDir, { recursive: true });

  return sourceTranscriptPath;
}

/**
 * Derive composition transcript from source-transcript.json + EditMap.
 * Reads script.md for VIDEO edits= declarations, applies EditMap.
 * Writes out/transcript.json.
 */
export function deriveCompositionTranscript(projectDir: string): void {
  const outDir = getOutDir(projectDir);
  const sourceTranscriptPath = path.join(outDir, "source-transcript.json");
  const transcriptPath = path.join(outDir, "transcript.json");
  const scriptPath = scriptFor(projectDir);

  const sourceTranscript = JSON.parse(readFileSync(sourceTranscriptPath, "utf-8")) as {
    startMs: number;
    endMs: number;
    text: string;
  }[];

  // Check for edits files: parse VIDEO declarations from script.md, or scan for *.edits.msm
  let editsFile: string | undefined;

  if (existsSync(scriptPath)) {
    const scriptText = readFileSync(scriptPath, "utf-8");
    const editsMatch = /^VIDEO\s+(?:\w+\s+)?\S+\s+.*?edits=(\S+)/m.exec(scriptText);
    if (editsMatch) editsFile = resolveMedia(projectDir, editsMatch[1]);
  }

  if (!editsFile) {
    // Scan project dir for *.edits.msm files
    const editsFiles = readdirSync(projectDir).filter((f) => f.endsWith(".edits.msm"));
    if (editsFiles.length > 0) editsFile = editsFiles[0];
  }

  if (editsFile) {
    const editsPath = path.resolve(projectDir, editsFile);
    if (existsSync(editsPath)) {
      const editMap = EditMap.parseEditsFile(readFileSync(editsPath, "utf-8"));
      const compositionTranscript = editMap.applyToTranscript(sourceTranscript as TranscriptCaption[]);
      writeFileSync(transcriptPath, JSON.stringify(compositionTranscript, null, 2));
      console.log(
        `Derived composition transcript: ${sourceTranscript.length} → ${compositionTranscript.length} words (via ${editsFile})`,
      );
    } else {
      console.warn(`Warning: edits file not found: ${editsFile}, copying source transcript`);
      writeFileSync(transcriptPath, readFileSync(sourceTranscriptPath, "utf-8"));
    }
  } else {
    // No edits — source transcript IS the composition transcript
    writeFileSync(transcriptPath, readFileSync(sourceTranscriptPath, "utf-8"));
    console.log(`No edits found, copied source transcript to ${transcriptPath}`);
  }
}

/**
 * Draft script.md using Claude from transcript and video declarations.
 * videoDeclarations: lines like "VIDEO main wide-screen.mp4 edits=wide-screen.edits.msm"
 */
export async function draftScript(
  projectDir: string,
  primaryVideoFile: string,
  videoDeclarations: string[],
): Promise<void> {
  interface Caption {
    text: string;
    startMs: number;
    endMs: number;
    timestampMs: number;
    confidence: number;
  }

  const transcriptPath = path.join(getOutDir(projectDir), "transcript.json");
  const scriptPath = scriptFor(projectDir);
  // Re-running init after a re-recorded host refreshes the transcript; it must not
  // replace a script someone has already written.
  if (existsSync(scriptPath)) {
    console.log(`script.md exists, not drafting: ${scriptPath}`);
    return;
  }

  const captions = JSON.parse(readFileSync(transcriptPath, "utf-8")) as Caption[];
  const transcript = captions
    .map((c) => c.text.trim())
    .join(" ")
    .replace(/\s+/g, " ");
  const durationSec = captions[captions.length - 1].endMs / 1000;

  console.log(`Transcript: ${transcript.length} chars, ${durationSec.toFixed(1)}s`);
  console.log("Calling Claude to draft script.md...");

  // Build VIDEO lines: use declarations if provided, else just the primary file
  const videoLines = videoDeclarations.length > 0 ? videoDeclarations : [`VIDEO ${primaryVideoFile}`];

  const prompt = `You are drafting a Motion Script Markup (MSM) file from a video transcript.

## MSM Format Rules

1. First line(s): VIDEO declaration(s) — use these exactly:
${videoLines.join("\n")}
2. Break transcript into phrase lines separated by blank lines
3. Bold **key words** to create timing anchors for visual effects
4. Add > visual cue lines after phrase lines to attach effects to anchors

## What to Bold

Bold words that deserve visual emphasis — these become timing anchors numbered [1], [2], [3] per phrase line:
- Product names, brand names, technical terms
- Key concepts and important nouns
- Call-to-action words (click, check out, subscribe)
- Emotionally charged words (amazing, problem, never)
- Numbers and statistics

## What NOT to Do

- Do NOT rewrite, rephrase, or clean up the transcript
- Do NOT remove filler words (um, uh, you know, like, right)
- Do NOT fix grammar or change word order
- Do NOT add words that aren't in the transcript
- Keep every word exactly as transcribed

## Visual Cues

Don't add shot, img, or sfx cues — those require specific asset files.
Bold words become timing anchors for later visual cue authoring.

## Structure Guidelines

- Use the title-card verb for impactful section headers: > [1]: title-card "Title Text"
- Each phrase line should be 1-3 sentences (a natural thought or breath group)

## Example

\`\`\`
VIDEO host.mp4

"How quickly can we find the **slow** query that's holding up checkout?"

I asked Tracewell, "Which queries got slower this week?" And it's gonna start reading the **database** logs.

And then we can even ask Tracewell to chart what changed after the last deploy.

**Give Tracewell a try today**.
> [1]: title-card "Give Tracewell a Try"
\`\`\`

## Transcript (${durationSec.toFixed(0)} seconds)

${transcript}

Output ONLY the script.md content. No code fences, no explanation, no preamble.`;

  const client = new Anthropic();
  const message = await client.messages.create({
    model: "claude-sonnet-4-5-20250929",
    max_tokens: 4096,
    temperature: 0.3,
    messages: [{ role: "user", content: prompt }],
  });

  const textBlock = message.content.find((b) => b.type === "text");
  if (textBlock?.type !== "text") {
    throw new Error("No text response from Claude");
  }

  writeFileSync(scriptPath, textBlock.text.trim() + "\n");
  console.log(`Wrote: ${scriptPath}`);
}

/**
 * Run face detection on a video file.
 * Checks global cache first (~/.cache/studio/faces/{videoHash}.json).
 * Writes face-bounds-{name}.json (or face-bounds.json for "default") to outDir.
 * `script` names the script whose cut this is: a cut's positions are kept with the project per script
 * (src/sidecars.ts), so two scripts cutting one recording don't overwrite each other's.
 */
export function detectFaces(videoPath: string, outDir: string, name: string, edits?: string, script?: string): void {
  // A VIDEO with edits= samples only its .edits.msm keeps (+2 s), not the whole take: 117 s → 15 s on a
  // 17-minute take (2026-11-17). The cut is part of the cache key, so a Descript re-edit re-detects
  // (fast: it reads only the cut). STUDIO_FACES_CUT_ONLY=0 scans the whole file instead.
  const cutOnly = process.env.STUDIO_FACES_CUT_ONLY !== "0" && !!edits && existsSync(edits);
  const absVideo = path.resolve(videoPath);
  const fbName = name === "default" ? "face-bounds.json" : `face-bounds-${name}.json`;
  const fbPath = path.join(outDir, fbName);

  // Already exists locally for this same video — skip. A sidecar records which video it came from,
  // so a new host under the same name (a real take replacing a stand-in) gets its own face bounds.
  // keyed on the picture, not the file: a new audio track on the same picture keeps its faces
  const picHash = existsSync(absVideo) ? pictureHash(absVideo) : undefined;
  const hash =
    picHash && cutOnly
      ? createHash("sha256").update(picHash).update(readFileSync(edits, "utf-8")).digest("hex").slice(0, 32) + "-cut"
      : picHash;
  const hashPath = fbPath.replace(/\.json$/, ".picturehash");
  const localHash = existsSync(hashPath) ? readFileSync(hashPath, "utf-8").trim() : undefined;
  // the whole file's positions are the recording's; a cut's are the script's
  const sideKey = cutOnly ? script : undefined;
  // with no sidecar, adopt an existing file only if it's newer than the video (an older one is
  // another video's: the stand-in's, before the real take landed)
  const adoptable =
    !localHash &&
    (statSync(fbPath, { throwIfNoEntry: false })?.mtimeMs ?? 0) >=
      (statSync(absVideo, { throwIfNoEntry: false })?.mtimeMs ?? Infinity);
  // the project's own record (media/…/host.faces.json) comes first
  if (hash && restoreFacesSidecar(absVideo, hash, fbPath, hashPath, sideKey)) return;
  if (existsSync(fbPath) && (!hash || localHash === hash || adoptable)) {
    if (hash && !localHash) writeFileSync(hashPath, hash);
    if (hash) keepFacesSidecar(absVideo, hash, fbPath, sideKey);
    return;
  }
  if (!hash) return;

  // Check global cache
  const cached = cacheGet("faces", `pic-${hash}.json`);
  if (cached) {
    mkdirSync(outDir, { recursive: true });
    copyFileSync(cached, fbPath);
    writeFileSync(hashPath, hash);
    console.log(`Face detection cache hit for ${name}, copied to ${fbPath}`);
    keepFacesSidecar(absVideo, hash, fbPath, sideKey);
    return;
  }

  // Run face detection
  const repoRoot = process.cwd();
  const est = estimate(absVideo, "faces");
  console.log(
    `→ Running face detection on ${path.basename(absVideo)} (${name}), once per recording${est ? `: ${est}${cutOnly ? ", less for the cut alone" : ""}` : ""}...`,
  );
  execSync(
    `"${venvPythonOrExit()}" scripts/generate-face-bounds.py "${absVideo}" --output "${fbName}" --out-dir "${outDir}"` +
      (cutOnly ? ` --keep "${path.resolve(edits)}"` : ""),
    {
      stdio: "inherit",
      cwd: repoRoot,
    },
  );

  // Cache the result
  if (existsSync(fbPath)) {
    cachePut("faces", `pic-${hash}.json`, fbPath);
    writeFileSync(hashPath, hash);
    keepFacesSidecar(absVideo, hash, fbPath, sideKey);
  }
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  loadEnvForCli(); // GROQ_API_KEY, ANTHROPIC_API_KEY (src/env.ts)
  const videoPath = process.argv[2];
  if (!videoPath) {
    console.error("Usage: npx tsx src/compiler/init.ts <video-file> [extra-video-lines...]");
    process.exit(1);
  }

  // Extra args are additional VIDEO lines, e.g. "VIDEO head wide-head.mp4"
  // They may arrive as a single quoted arg or split by the shell, so rejoin them.
  const extraVideoLines: string[] = [];
  {
    const rest = process.argv.slice(3);
    let current: string[] = [];
    for (const arg of rest) {
      if (arg.toUpperCase() === "VIDEO" && current.length > 0) {
        extraVideoLines.push(current.join(" "));
        current = [arg];
      } else {
        current.push(arg);
      }
    }
    if (current.length > 0) extraVideoLines.push(current.join(" "));
  }

  const absVideo = path.resolve(videoPath);
  const projectDir = path.dirname(absVideo);
  const videoFile = path.basename(absVideo);
  const outDir = getOutDir(projectDir);

  // Step 1: Whisper transcription (with caching)
  await whisperTranscribe(absVideo, outDir);

  // Step 2: Derive composition transcript
  deriveCompositionTranscript(projectDir);

  // Step 3: Draft script.md with Claude
  await draftScript(projectDir, videoFile, extraVideoLines);
}
