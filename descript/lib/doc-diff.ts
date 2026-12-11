/**
 * Structural diff for Descript documents.
 *
 * Compares two DescriptDocument instances field-by-field across key categories.
 * Designed for roundtrip testing: export → import → re-export → diff.
 */

import type {
  DescriptDocument,
  Composition,
  SequenceScene,
  Transcript,
  Tau,
  Effect,
  MediaRef,
  Voice,
  Folder,
  TrackComponent,
} from "./types.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface DiffEntry {
  category: "composition" | "scene" | "media" | "voice" | "document" | "transcript";
  path: string;
  expected: unknown;
  actual: unknown;
  severity: "structural" | "cosmetic";
}

export interface DiffResult {
  pass: boolean;
  differences: DiffEntry[];
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function eq(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function diffScalar(
  category: DiffEntry["category"],
  path: string,
  expected: unknown,
  actual: unknown,
  severity: DiffEntry["severity"],
  out: DiffEntry[]
): void {
  if (!eq(expected, actual)) {
    out.push({ category, path, expected, actual, severity });
  }
}

// ─── Effect comparison ──────────────────────────────────────────────────────

function diffEffects(
  category: DiffEntry["category"],
  basePath: string,
  before: Effect[],
  after: Effect[],
  out: DiffEntry[]
): void {
  diffScalar(category, `${basePath}.length`, before.length, after.length, "structural", out);
  const len = Math.min(before.length, after.length);
  for (let i = 0; i < len; i++) {
    const prefix = `${basePath}[${i}]`;
    const b = before[i];
    const a = after[i];
    diffScalar(category, `${prefix}.type`, b.type, a.type, "structural", out);
    diffScalar(category, `${prefix}.isDisabled`, b.isDisabled, a.isDisabled, "structural", out);
    diffScalar(category, `${prefix}.keyframes`, b.keyframes, a.keyframes, "structural", out);
  }
}

// ─── Component comparison ───────────────────────────────────────────────────

function diffComponents(
  category: DiffEntry["category"],
  basePath: string,
  before: unknown[],
  after: unknown[],
  out: DiffEntry[]
): void {
  diffScalar(category, `${basePath}.length`, before.length, after.length, "structural", out);
  const len = Math.min(before.length, after.length);
  for (let i = 0; i < len; i++) {
    const prefix = `${basePath}[${i}]`;
    const b = before[i] as Record<string, unknown>;
    const a = after[i] as Record<string, unknown>;
    diffScalar(category, `${prefix}.type`, b.type, a.type, "structural", out);
    diffScalar(category, `${prefix}.id`, b.id, a.id, "structural", out);
    // tauAnchor
    if (b.tauAnchor || a.tauAnchor) {
      diffScalar(category, `${prefix}.tauAnchor`, b.tauAnchor, a.tauAnchor, "structural", out);
    }
    // MarkerComponent text
    if (b.type === "markerComponent" || a.type === "markerComponent") {
      diffScalar(category, `${prefix}.text`, b.text, a.text, "structural", out);
    }
    // CardBoundaryComponent layers
    if (b.layers || a.layers) {
      const bLayers = (b.layers as unknown[]) ?? [];
      const aLayers = (a.layers as unknown[]) ?? [];
      diffScalar(category, `${prefix}.layers.length`, bLayers.length, aLayers.length, "structural", out);
    }
  }
}

// ─── Tau comparison ─────────────────────────────────────────────────────────

function diffTaus(
  category: DiffEntry["category"],
  basePath: string,
  before: Tau[],
  after: Tau[],
  out: DiffEntry[]
): void {
  diffScalar(category, `${basePath}.length`, before.length, after.length, "structural", out);
  const len = Math.min(before.length, after.length);
  for (let i = 0; i < len; i++) {
    const prefix = `${basePath}[${i}]`;
    const b = before[i];
    const a = after[i];
    diffScalar(category, `${prefix}.text`, b.text?.string, a.text?.string, "structural", out);
    // text.attributes — formatting marks, speaker labels, highlights
    diffScalar(category, `${prefix}.text.attributes`, b.text?.attributes, a.text?.attributes, "structural", out);
    // audioSegment
    const bs = b.audioSegment;
    const as = a.audioSegment;
    if (bs && as) {
      diffScalar(category, `${prefix}.audioSegment.mediaRefId`, bs.mediaRefId, as.mediaRefId, "structural", out);
      diffScalar(category, `${prefix}.audioSegment.offset`, bs.offset, as.offset, "structural", out);
      diffScalar(category, `${prefix}.audioSegment.duration`, bs.duration, as.duration, "structural", out);
      if (bs.speed !== undefined || as.speed !== undefined) {
        diffScalar(category, `${prefix}.audioSegment.speed`, bs.speed, as.speed, "structural", out);
      }
      if (bs.gain !== undefined || as.gain !== undefined) {
        diffScalar(category, `${prefix}.audioSegment.gain`, bs.gain, as.gain, "structural", out);
      }
      // audioSegment effects (per-clip effects like fades)
      if (bs.effects || as.effects) {
        diffScalar(category, `${prefix}.audioSegment.effects`, bs.effects, as.effects, "structural", out);
      }
      // fades
      if (bs.videoFades || as.videoFades) {
        diffScalar(category, `${prefix}.audioSegment.videoFades`, bs.videoFades, as.videoFades, "structural", out);
      }
      if (bs.audioFades || as.audioFades) {
        diffScalar(category, `${prefix}.audioSegment.audioFades`, bs.audioFades, as.audioFades, "structural", out);
      }
    } else if (!!bs !== !!as) {
      diffScalar(category, `${prefix}.audioSegment`, bs ? "present" : "absent", as ? "present" : "absent", "structural", out);
    }
    diffScalar(category, `${prefix}.isScriptClip`, b.isScriptClip, a.isScriptClip, "structural", out);
    diffScalar(category, `${prefix}.ignoreAlignment`, b.ignoreAlignment, a.ignoreAlignment, "cosmetic", out);
  }
}

// ─── Timeline comparison (shared by compositions, scenes, transcripts) ──────

function diffTimeline(
  category: DiffEntry["category"],
  basePath: string,
  before: { timeline: { superTau: { taus: Tau[]; effects?: unknown[]; gain?: number; pan?: number }; cards?: TrackComponent; pins?: TrackComponent; cues?: TrackComponent; noAudioTrack?: TrackComponent } },
  after: { timeline: { superTau: { taus: Tau[]; effects?: unknown[]; gain?: number; pan?: number }; cards?: TrackComponent; pins?: TrackComponent; cues?: TrackComponent; noAudioTrack?: TrackComponent } },
  out: DiffEntry[]
): void {
  diffTaus(category, `${basePath}.timeline.taus`, before.timeline.superTau.taus, after.timeline.superTau.taus, out);

  // SuperTau-level gain/pan/effects
  const bSt = before.timeline.superTau;
  const aSt = after.timeline.superTau;
  if (bSt.gain !== undefined || aSt.gain !== undefined) {
    diffScalar(category, `${basePath}.timeline.superTau.gain`, bSt.gain, aSt.gain, "structural", out);
  }
  if (bSt.pan !== undefined || aSt.pan !== undefined) {
    diffScalar(category, `${basePath}.timeline.superTau.pan`, bSt.pan, aSt.pan, "structural", out);
  }
  if (bSt.effects || aSt.effects) {
    diffScalar(category, `${basePath}.timeline.superTau.effects`, bSt.effects, aSt.effects, "structural", out);
  }

  // Cards — full component comparison
  const bCards = before.timeline.cards?.components ?? [];
  const aCards = after.timeline.cards?.components ?? [];
  diffComponents(category, `${basePath}.timeline.cards`, bCards, aCards, out);

  // Pins
  const bPins = before.timeline.pins?.components ?? [];
  const aPins = after.timeline.pins?.components ?? [];
  diffComponents(category, `${basePath}.timeline.pins`, bPins, aPins, out);

  // Cues
  const bCues = before.timeline.cues?.components ?? [];
  const aCues = after.timeline.cues?.components ?? [];
  diffScalar(category, `${basePath}.timeline.cues.length`, bCues.length, aCues.length, "structural", out);

  // noAudioTrack
  const bNoAudio = before.timeline.noAudioTrack?.components ?? [];
  const aNoAudio = after.timeline.noAudioTrack?.components ?? [];
  diffScalar(category, `${basePath}.timeline.noAudioTrack.length`, bNoAudio.length, aNoAudio.length, "structural", out);
}

// ─── Scene-level fields (shared by compositions, sequenceScenes, transcripts)

function diffSceneFields(
  category: DiffEntry["category"],
  prefix: string,
  before: { gain?: number; pan?: number; isMuted?: boolean; isSoloed?: boolean; effects?: Effect[] },
  after: { gain?: number; pan?: number; isMuted?: boolean; isSoloed?: boolean; effects?: Effect[] },
  out: DiffEntry[]
): void {
  if (before.gain !== undefined || after.gain !== undefined) {
    diffScalar(category, `${prefix}.gain`, before.gain, after.gain, "structural", out);
  }
  if (before.pan !== undefined || after.pan !== undefined) {
    diffScalar(category, `${prefix}.pan`, before.pan, after.pan, "structural", out);
  }
  diffScalar(category, `${prefix}.isMuted`, before.isMuted, after.isMuted, "structural", out);
  diffScalar(category, `${prefix}.isSoloed`, before.isSoloed, after.isSoloed, "structural", out);
  diffEffects(category, `${prefix}.effects`, before.effects ?? [], after.effects ?? [], out);
}

// ─── VideoMetadata comparison ───────────────────────────────────────────────

function diffVideoMeta(
  category: DiffEntry["category"],
  prefix: string,
  before?: { width: number; height: number; framerateNumerator: number; framerateDenominator: number },
  after?: { width: number; height: number; framerateNumerator: number; framerateDenominator: number }
): DiffEntry[] {
  const out: DiffEntry[] = [];
  if (before && after) {
    diffScalar(category, `${prefix}.videoMetadata.width`, before.width, after.width, "structural", out);
    diffScalar(category, `${prefix}.videoMetadata.height`, before.height, after.height, "structural", out);
    diffScalar(category, `${prefix}.videoMetadata.framerateNumerator`, before.framerateNumerator, after.framerateNumerator, "structural", out);
    diffScalar(category, `${prefix}.videoMetadata.framerateDenominator`, before.framerateDenominator, after.framerateDenominator, "structural", out);
  } else if (!!before !== !!after) {
    diffScalar(category, `${prefix}.videoMetadata`, before ? "present" : "absent", after ? "present" : "absent", "cosmetic", out);
  }
  return out;
}

// ─── Composition comparison ─────────────────────────────────────────────────

function diffCompositions(before: Composition[], after: Composition[], out: DiffEntry[]): void {
  diffScalar("composition", "compositions.length", before.length, after.length, "structural", out);
  const len = Math.min(before.length, after.length);

  for (let i = 0; i < len; i++) {
    const b = before[i];
    const a = after[i];
    const prefix = `compositions[${i}]`;
    diffScalar("composition", `${prefix}.name`, b.name, a.name, "structural", out);
    diffTimeline("composition", prefix, b, a, out);
    diffSceneFields("composition", prefix, b, a, out);
    out.push(...diffVideoMeta("composition", prefix, b.videoMetadata, a.videoMetadata));
    diffScalar("composition", `${prefix}.isVideo`, b.isVideo, a.isVideo, "cosmetic", out);
    if (b.features || a.features) {
      diffScalar("composition", `${prefix}.features`, b.features, a.features, "cosmetic", out);
    }
  }
}

// ─── Scene comparison ───────────────────────────────────────────────────────

function diffScenes(before: SequenceScene[], after: SequenceScene[], out: DiffEntry[]): void {
  diffScalar("scene", "sequenceScenes.length", before.length, after.length, "structural", out);
  const len = Math.min(before.length, after.length);

  for (let i = 0; i < len; i++) {
    const b = before[i];
    const a = after[i];
    const prefix = `sequenceScenes[${i}]`;
    diffScalar("scene", `${prefix}.name`, b.name, a.name, "structural", out);
    diffTimeline("scene", prefix, b, a, out);
    diffSceneFields("scene", prefix, b, a, out);
    out.push(...diffVideoMeta("scene", prefix, b.videoMetadata, a.videoMetadata));
  }
}

// ─── Transcript comparison ──────────────────────────────────────────────────

function diffTranscripts(before: Transcript[], after: Transcript[], out: DiffEntry[]): void {
  diffScalar("transcript", "transcripts.length", before.length, after.length, "structural", out);
  const len = Math.min(before.length, after.length);

  for (let i = 0; i < len; i++) {
    const b = before[i];
    const a = after[i];
    const prefix = `transcripts[${i}]`;
    diffScalar("transcript", `${prefix}.name`, b.name, a.name, "cosmetic", out);
    diffScalar("transcript", `${prefix}.transcriptVoiceoverRefId`, b.transcriptVoiceoverRefId, a.transcriptVoiceoverRefId, "structural", out);
    diffTimeline("transcript", prefix, b, a, out);
    diffSceneFields("transcript", prefix, b, a, out);
    out.push(...diffVideoMeta("transcript", prefix, b.videoMetadata, a.videoMetadata));
  }
}

// ─── Media comparison ───────────────────────────────────────────────────────

function diffMedia(before: MediaRef[], after: MediaRef[], out: DiffEntry[]): void {
  diffScalar("media", "mediaRefs.length", before.length, after.length, "structural", out);

  const beforeById = new Map(before.map((m) => [m.id, m]));
  const afterById = new Map(after.map((m) => [m.id, m]));

  // Check for missing/added
  for (const id of beforeById.keys()) {
    if (!afterById.has(id)) {
      out.push({ category: "media", path: `mediaRef[${id}]`, expected: "present", actual: "missing", severity: "structural" });
    }
  }
  for (const id of afterById.keys()) {
    if (!beforeById.has(id)) {
      out.push({ category: "media", path: `mediaRef[${id}]`, expected: "missing", actual: "added", severity: "structural" });
    }
  }

  // Compare matching refs
  for (const [id, b] of beforeById) {
    const a = afterById.get(id);
    if (!a) continue;
    const prefix = `mediaRef[${id.substring(0, 8)}]`;
    diffScalar("media", `${prefix}.assetGuid`, b.assetGuid, a.assetGuid, "structural", out);
    diffScalar("media", `${prefix}.displayName`, b.displayName, a.displayName, "cosmetic", out);
    diffScalar("media", `${prefix}.source`, b.source, a.source, "cosmetic", out);
    diffScalar("media", `${prefix}.visualRole`, b.visualRole, a.visualRole, "cosmetic", out);
    // voiceover
    diffScalar("media", `${prefix}.voiceover.present`, !!b.voiceover, !!a.voiceover, "structural", out);
    if (b.voiceover && a.voiceover) {
      diffScalar("media", `${prefix}.voiceover.speakerId`, b.voiceover.speakerId, a.voiceover.speakerId, "structural", out);
      diffScalar("media", `${prefix}.voiceover.type`, b.voiceover.type, a.voiceover.type, "cosmetic", out);
      // alignment word count (not full content — too large)
      const bWords = b.voiceover.metadata?.alignment?.length ?? 0;
      const aWords = a.voiceover.metadata?.alignment?.length ?? 0;
      diffScalar("media", `${prefix}.voiceover.alignment.length`, bWords, aWords, "structural", out);
    }
    // audio
    if (b.audio && a.audio) {
      diffScalar("media", `${prefix}.audio.duration`, b.audio.duration, a.audio.duration, "structural", out);
      diffScalar("media", `${prefix}.audio.channelCount`, b.audio.channelCount, a.audio.channelCount, "cosmetic", out);
      diffScalar("media", `${prefix}.audio.trackSceneIds`, b.audio.trackSceneIds, a.audio.trackSceneIds, "structural", out);
    } else if (!!b.audio !== !!a.audio) {
      diffScalar("media", `${prefix}.audio`, b.audio ? "present" : "absent", a.audio ? "present" : "absent", "structural", out);
    }
    // video
    if (b.video && a.video) {
      diffScalar("media", `${prefix}.video`, b.video, a.video, "cosmetic", out);
    } else if (!!b.video !== !!a.video) {
      diffScalar("media", `${prefix}.video`, b.video ? "present" : "absent", a.video ? "present" : "absent", "cosmetic", out);
    }
  }
}

// ─── Voice comparison ───────────────────────────────────────────────────────

function diffVoices(before: Voice[], after: Voice[], out: DiffEntry[]): void {
  diffScalar("voice", "voices.length", before.length, after.length, "structural", out);

  // Sort by id for stable comparison
  const sortedBefore = [...before].sort((a, b) => a.id.localeCompare(b.id));
  const sortedAfter = [...after].sort((a, b) => a.id.localeCompare(b.id));
  const len = Math.min(sortedBefore.length, sortedAfter.length);

  for (let i = 0; i < len; i++) {
    const b = sortedBefore[i];
    const a = sortedAfter[i];
    const prefix = `voices[${b.id}]`;
    diffScalar("voice", `${prefix}.id`, b.id, a.id, "structural", out);
    diffScalar("voice", `${prefix}.name`, b.name, a.name, "structural", out);
    diffScalar("voice", `${prefix}.speakerId`, b.speakerId, a.speakerId, "structural", out);
    diffScalar("voice", `${prefix}.type`, b.type, a.type, "cosmetic", out);
    diffScalar("voice", `${prefix}.color`, b.color, a.color, "cosmetic", out);
  }
}

// ─── Folder comparison ──────────────────────────────────────────────────────

function diffFolder(
  path: string,
  before?: Folder,
  after?: Folder,
  out?: DiffEntry[]
): void {
  if (!out) return;
  if (before && after) {
    diffScalar("document", `${path}.id`, before.id, after.id, "cosmetic", out);
    diffScalar("document", `${path}.items.length`, before.items?.length ?? 0, after.items?.length ?? 0, "cosmetic", out);
  } else if (!!before !== !!after) {
    diffScalar("document", path, before ? "present" : "absent", after ? "present" : "absent", "cosmetic", out);
  }
}

// ─── Document-level comparison ──────────────────────────────────────────────

function diffDocLevel(before: DescriptDocument, after: DescriptDocument, out: DiffEntry[]): void {
  diffScalar("document", "documentVersion", before.documentVersion, after.documentVersion, "cosmetic", out);
  if (before.validity && after.validity) {
    diffScalar("document", "validity.isAlignmentValid", before.validity.isAlignmentValid, after.validity.isAlignmentValid, "cosmetic", out);
    diffScalar("document", "validity.version", before.validity.version, after.validity.version, "cosmetic", out);
  }
  diffScalar("document", "isStoryboard", before.isStoryboard, after.isStoryboard, "cosmetic", out);
  diffScalar("document", "isTutorial", before.isTutorial, after.isTutorial, "cosmetic", out);

  // Highlighters
  const bHL = before.highlighters;
  const aHL = after.highlighters;
  diffScalar("document", "highlighters", bHL, aHL, "cosmetic", out);

  // Features
  if (before.features || after.features) {
    diffScalar("document", "features", before.features, after.features, "cosmetic", out);
  }

  // Folders
  diffFolder("rootFolder", before.rootFolder, after.rootFolder, out);
  diffFolder("rootCompositionFolder", before.rootCompositionFolder, after.rootCompositionFolder, out);
  diffFolder("rootMediaFileFolder", before.rootMediaFileFolder, after.rootMediaFileFolder, out);
  diffFolder("rootSceneFolder", before.rootSceneFolder, after.rootSceneFolder, out);
  diffFolder("rootMediaFolder", before.rootMediaFolder, after.rootMediaFolder, out);
}

// ─── Main diff ──────────────────────────────────────────────────────────────

export function diffDocuments(before: DescriptDocument, after: DescriptDocument): DiffResult {
  const differences: DiffEntry[] = [];

  diffCompositions(before.compositions, after.compositions, differences);
  diffScenes(before.sequenceScenes ?? [], after.sequenceScenes ?? [], differences);
  diffTranscripts(before.transcripts, after.transcripts, differences);
  diffMedia(before.mediaLibrary.mediaRefs, after.mediaLibrary.mediaRefs, differences);
  diffVoices(before.voices ?? [], after.voices ?? [], differences);
  diffDocLevel(before, after, differences);

  return {
    pass: differences.filter((d) => d.severity === "structural").length === 0,
    differences,
  };
}
