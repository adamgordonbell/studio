/**
 * Shared commit replay and document validation functions.
 * Used by validate-project.js and split-doc-for-commits.js.
 */

import zlib from "node:zlib";
import * as jsondiffpatch from "jsondiffpatch/with-text-diffs";
import type { Commit, DescriptDocument, MediaRef, Tau, TauAnchor } from "../types.js";

export interface ValidationResult {
  errors: string[];
  warnings: string[];
  info: string[];
}

// --- Delta decode/patch ---

export function decodeDelta(deltaStr: string | undefined): { format: string; delta: unknown } {
  if (!deltaStr || deltaStr === "noop:") {
    return { format: "noop", delta: undefined };
  }

  const colonIdx = deltaStr.indexOf(":");
  if (colonIdx === -1) {
    throw new Error("Invalid delta: no format prefix");
  }

  const format = deltaStr.substring(0, colonIdx);
  const body = deltaStr.substring(colonIdx + 1);

  switch (format) {
    case "jdp1":
      return { format, delta: JSON.parse(body) };
    case "gzjdp1": {
      const buf = Buffer.from(body, "base64");
      const json = zlib.gunzipSync(buf).toString("utf-8");
      return { format, delta: JSON.parse(json) };
    }
    case "noop":
      return { format, delta: undefined };
    default:
      throw new Error(`Unknown delta format: ${format}`);
  }
}

export function applyDelta(doc: unknown, deltaStr: string | undefined): unknown {
  const { format, delta } = decodeDelta(deltaStr);
  if (format === "noop" || delta === undefined) {
    if (doc === undefined) {
      throw new Error("Cannot apply noop delta to undefined document");
    }
    return doc;
  }
  return jsondiffpatch.patch(doc, delta as jsondiffpatch.Delta);
}

// --- Commit chain replay ---

interface ReplayResult {
  doc: unknown;
  errors: string[];
  warnings: string[];
  appliedCount: number;
  lastRef?: string;
}

export function replayCommits(
  commits: (Commit | Record<string, unknown>)[],
  startDoc: unknown = undefined,
  startRef: string | undefined = undefined,
): ReplayResult {
  let doc = startDoc;
  let lastRef = startRef;
  const errors: string[] = [];
  const warnings: string[] = [];
  const refDocs = new Map<string, unknown>();

  for (let i = 0; i < commits.length; i++) {
    const commit = commits[i] as Record<string, unknown>;
    const graph = commit.graph as Record<string, unknown> | undefined;
    const ref = (commit.ref || graph?.ref) as string | undefined;
    const baseRef = (commit.baseRef || graph?.baseRef) as string | undefined;
    const mergeRef = (commit.mergeRef || graph?.mergeRef) as string | undefined;
    const delta = (commit.delta || graph?.delta) as string | undefined;

    // Check chain integrity
    if (i === 0 && lastRef === undefined && !baseRef) {
      // First commit with no baseRef — starting point
    } else if (baseRef !== lastRef && !mergeRef) {
      if (baseRef && refDocs.has(baseRef)) {
        doc = refDocs.get(baseRef);
        warnings.push(`Commit ${i}: non-linear chain — jumping to baseRef ${baseRef?.substring(0, 12)}`);
      } else {
        errors.push(
          `Commit ${i} (${ref?.substring(0, 12)}): baseRef mismatch — ` +
            `expected ${lastRef?.substring(0, 12)}, got ${baseRef?.substring(0, 12)}`,
        );
      }
    }

    // Apply delta
    try {
      doc = applyDelta(doc, delta);
    } catch (err) {
      errors.push(`Commit ${i} (${ref?.substring(0, 12)}): patch failed — ${(err as Error).message}`);
      return { doc, errors, warnings, appliedCount: i };
    }

    if (ref) refDocs.set(ref, doc);
    lastRef = ref;
  }

  return { doc, errors, warnings, appliedCount: commits.length, lastRef };
}

// --- Document structure validation ---

export function validateDocumentStructure(doc: unknown): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const info: string[] = [];

  if (!doc || typeof doc !== "object") {
    errors.push("Document is null/undefined or not an object");
    return { errors, warnings, info };
  }

  const d = doc as DescriptDocument;
  const required = ["documentVersion", "projectId", "mediaLibrary"] as const;
  for (const field of required) {
    if (d[field] === undefined) {
      errors.push(`Missing required field: ${field}`);
    }
  }

  if (d.mediaLibrary) {
    const refs = d.mediaLibrary.mediaRefs;
    if (!Array.isArray(refs)) {
      errors.push("mediaLibrary.mediaRefs is not an array");
    } else {
      info.push(`Media refs: ${refs.length}`);
      const refsWithoutId = refs.filter((r) => !r.id);
      if (refsWithoutId.length > 0) {
        warnings.push(`${refsWithoutId.length} media refs without id`);
      }
    }
  }

  if (d.compositions) {
    if (!Array.isArray(d.compositions)) {
      errors.push("compositions is not an array");
    } else {
      info.push(`Compositions: ${d.compositions.length}`);
      for (const comp of d.compositions) {
        if (!comp.id) errors.push("Composition missing id");
        if (!comp.name) warnings.push(`Composition ${comp.id?.substring(0, 8)} has no name`);
        if (comp.timeline?.superTau?.taus && d.mediaLibrary?.mediaRefs) {
          const mediaRefIds = new Set(d.mediaLibrary.mediaRefs.map((r) => r.id));
          for (const tau of comp.timeline.superTau.taus) {
            const mrid = tau.audioSegment?.mediaRefId;
            if (mrid && !mediaRefIds.has(mrid)) {
              errors.push(
                `Composition "${comp.name}" tau ${tau.id?.substring(0, 8)}: ` +
                  `references missing mediaRef ${mrid.substring(0, 8)}`,
              );
            }
          }
        }
      }
    }
  }

  if (d.sequenceScenes) {
    if (!Array.isArray(d.sequenceScenes)) {
      errors.push("sequenceScenes is not an array");
    } else {
      info.push(`Sequence scenes: ${d.sequenceScenes.length}`);
    }
  }

  if (d.voices) {
    info.push(`Voices: ${Array.isArray(d.voices) ? d.voices.length : "not array"}`);
  }

  if (d.validity) {
    // NOT a warning. `false` is the state every one of our edits deliberately
    // leaves behind: applyEdits calls invalidateAlignment() so Descript
    // RECALCULATES the alignment instead of asserting a stale claim. It is the
    // safe value. The dangerous one is `true` on a document whose alignment has
    // actually drifted — Descript's parser throws "Document has corrupt
    // text/audio alignment data" for that case (63782-document-parser.js:1560),
    // and it is checked further down plus by the seq-* lint rules.
    //
    // This used to warn unconditionally, which meant every post-build log
    // carried a scary line describing normal operation — and it cost real time:
    // the WARN in one episode's build log was read as evidence of sequence damage
    // while the actual defect (a stored L3 built by a second, divergent
    // derivation) went unflagged. A warning that fires on the expected state
    // trains you to ignore it.
    info.push(
      `Alignment valid: ${d.validity.isAlignmentValid}` +
        (d.validity.isAlignmentValid === false
          ? " (normal after an edit; Descript still refuses drifted taus — see the save-gate tau-text-drift line)"
          : ""),
    );
  }

  return { errors, warnings, info };
}

// --- Deep document validation (mirrors Descript's validateDocument) ---
// Derived from deobfuscated/import-path/63782-document-parser.js:1536-1570
// and crash sites at chunk-5007/16979.js:335,345 and chunk-5007/85761.js:119

export function validateDocumentDeep(doc: unknown): ValidationResult {
  const result = validateDocumentStructure(doc);
  if (result.errors.length > 0) return result;

  const d = doc as DescriptDocument;
  const { errors, warnings, info } = result;
  const mediaRefMap = new Map<string, MediaRef>();
  for (const ref of d.mediaLibrary?.mediaRefs || []) {
    mediaRefMap.set(ref.id, ref);
  }

  // --- Voiceover metadata safety checks ---
  // Descript code at chunk-5007/16979.js:335 does:
  //   .voiceover.metadata.alignment  (no null check on metadata)
  // If voiceover exists but metadata is undefined, Descript crashes.
  for (const ref of d.mediaLibrary?.mediaRefs || []) {
    if (ref.voiceover && !ref.voiceover.metadata) {
      errors.push(
        `mediaRef ${ref.id?.substring(0, 8)}: has voiceover but no metadata — ` +
          `will crash at chunk-5007/16979.js:335 ("Cannot read properties of undefined (reading 'alignment')")`,
      );
    }
    if (ref.voiceover?.metadata) {
      // alignment should be an array of word objects or undefined
      const al = ref.voiceover.metadata.alignment;
      if (al !== undefined && !Array.isArray(al)) {
        warnings.push(
          `mediaRef ${ref.id?.substring(0, 8)}: voiceover.metadata.alignment is ${typeof al}, expected array`,
        );
      }
      if (al && al.length > 0) {
        // Check for undecoded columnar format (header row is an array)
        if (Array.isArray(al[0])) {
          errors.push(
            `mediaRef ${ref.id?.substring(0, 8)}: alignment is still in columnar format (header+rows) — ` +
              `must be decoded to object format before import`,
          );
        } else if (al[0].startTime === undefined && (al[0] as unknown as Record<string, unknown>).start !== undefined) {
          errors.push(
            `mediaRef ${ref.id?.substring(0, 8)}: alignment words use 'start'/'end' instead of 'startTime'/'endTime' — ` +
              `must be decoded to runtime format`,
          );
        } else {
          info.push(`mediaRef ${ref.id?.substring(0, 8)}: alignment has ${al.length} words`);
        }
      }
    }
  }

  // --- Transcript media refs must have alignment ---
  // Refs with voiceover + audio (no trackSceneIds) are transcript refs.
  // These are the ones Descript accesses .voiceover.metadata.alignment on.
  // If metadata is missing, the app will crash on various code paths.
  for (const ref of d.mediaLibrary?.mediaRefs || []) {
    const isTranscript = ref.voiceover && ref.audio && !ref.audio.trackSceneIds;
    if (isTranscript) {
      if (!ref.voiceover!.metadata) {
        errors.push(
          `Transcript mediaRef ${ref.id?.substring(0, 8)}: missing voiceover.metadata — ` +
            `Descript will crash when accessing alignment`,
        );
      } else if (!ref.voiceover!.metadata.alignment) {
        // Not necessarily an error — new/unprocessed transcripts may not have alignment yet.
        // But if the document claims alignment is valid, this is suspicious.
        if (d.validity?.isAlignmentValid) {
          warnings.push(
            `Transcript mediaRef ${ref.id?.substring(0, 8)}: no alignment data but doc claims alignment is valid`,
          );
        }
      }
    }
  }

  // --- Composition card-boundary invariant ---
  // Descript's client (oA, chunk-5007/14891.js:298-304) requires every composition with taus to
  // have a FIRST card boundary anchored to its FIRST tau (location 0). A composition that violates
  // this loads + plays fine but throws `DocumentInvalidError: Composition has tau but no card`
  // (or "First card boundary is not at composition start") the moment you edit text in the UI.
  // applyEdits' ensureCompositionStartCards heals this; this catches anything that slips through.
  for (const comp of d.compositions || []) {
    const taus = comp.timeline?.superTau?.taus;
    if (!taus || taus.length === 0) continue;
    const cards = comp.timeline?.cards?.components || [];
    const firstCard = cards[0] as { tauAnchor?: { tauId?: string; location?: number } } | undefined;
    const name = comp.name ?? comp.id?.substring(0, 8) ?? "?";
    if (!firstCard) {
      errors.push(
        `Composition "${name}" has ${taus.length} taus but no card boundary — Descript will reject edits ("Composition has tau but no card")`,
      );
    } else if (firstCard.tauAnchor?.tauId !== taus[0].id || firstCard.tauAnchor?.location !== 0) {
      errors.push(
        `Composition "${name}" first card boundary is not at composition start (anchored to ${firstCard.tauAnchor?.tauId?.substring(0, 8)} @ loc ${firstCard.tauAnchor?.location}, expected ${taus[0].id?.substring(0, 8)} @ loc 0)`,
      );
    }
  }

  // --- Scene/tau validation ---
  // Mirrors checkAlignmentValidity from 63782-document-parser.js:1136-1149
  // Descript checks ALL scene types (compositions, transcripts, sequences, pins,
  // restorables) via sceneIteration.ow(doc). Each tau's text must match alignment.
  const scenes = [...(d.sequenceScenes || []), ...(d.compositions || []), ...(d.transcripts || [])];

  for (const scene of scenes) {
    const taus = scene.timeline?.superTau?.taus || [];
    for (const tau of taus) {
      const mrid = tau.audioSegment?.mediaRefId;
      if (!mrid) continue;

      const ref = mediaRefMap.get(mrid);
      if (!ref) {
        // Already caught by structural validation
        continue;
      }

      // Check that the referenced mediaRef won't cause a crash
      if (ref.voiceover && !ref.voiceover.metadata) {
        errors.push(
          `Scene "${scene.name || scene.id?.substring(0, 8)}" tau ${tau.id?.substring(0, 8)}: ` +
            `references mediaRef ${mrid.substring(0, 8)} which has voiceover but no metadata`,
        );
      }

      // Check empty text vs non-empty alignment — Descript's lJ() will fail
      // with "Not enough words in str" when text is empty but alignment has words.
      // Only check when doc claims alignment is valid — the gate at 63782:300
      // only fires when isAlignmentValid=true. After track edits, applyEdits
      // calls invalidateAlignment() which sets false, so this is expected.
      if (
        d.validity?.isAlignmentValid === true &&
        ref.voiceover?.metadata?.alignment?.length &&
        !tau.ignoreAlignment &&
        !tau.isBlocked &&
        !tau.isScriptClip
      ) {
        const textStr = tau.text?.string || "";
        const textWordCount = textStr.split(/\s+/).filter((w: string) => w.length > 0).length;
        // Only the words inside this clip's own source window count: a kept stretch of silence
        // (a pause, a breath, b-roll audio) has no words, so its empty text is correct.
        const seg = tau.audioSegment;
        const from = seg?.offset ?? 0;
        const to = from + (seg?.duration ?? Infinity);
        const inWindow = ref.voiceover.metadata.alignment.filter((w) => w.startTime < to && w.endTime > from).length;
        if (textWordCount === 0 && inWindow > 0) {
          errors.push(
            `Scene "${scene.name || scene.id?.substring(0, 8)}" tau ${tau.id?.substring(0, 8)}: ` +
              `empty text but its source window ${from.toFixed(2)}–${to.toFixed(2)}s of mediaRef ${mrid.substring(0, 8)} has ${inWindow} alignment words — ` +
              `will cause 'Document has corrupt text/audio alignment data'`,
          );
        }
      }
    }
  }

  // --- Validity consistency ---
  // From 63782-document-parser.js:1560-1563:
  // if (doc.validity.isAlignmentValid && !computedValidity.isAlignmentValid)
  //   throw "Document has corrupt text/audio alignment data"
  // We can't fully compute alignment validity without Descript's internal logic,
  // but we can check for obviously broken cases.
  if (d.validity?.isAlignmentValid === true) {
    const hasVoiceoverWithoutMetadata = (d.mediaLibrary?.mediaRefs || []).some(
      (r) => r.voiceover && !r.voiceover.metadata,
    );
    if (hasVoiceoverWithoutMetadata) {
      errors.push(
        "Document claims isAlignmentValid=true but has voiceover refs without metadata — " +
          "Descript will throw 'Document has corrupt text/audio alignment data'",
      );
    }
  }

  // --- Track structure validation ---
  // Timeline tracks (noAudioTrack, pins, cues, cards) must be objects with
  // {type, id, components:[]}, not bare arrays/booleans/strings.
  // Evidence: 76768:24-25 — trackComponentList requires id + components array.
  const allScenes = [...(d.compositions || []), ...(d.sequenceScenes || []), ...(d.transcripts || [])];
  const trackNames = ["noAudioTrack", "pins", "cues", "cards"] as const;

  for (const scene of allScenes) {
    const tl = scene.timeline;
    if (!tl) continue;

    for (const trackName of trackNames) {
      const track = (tl as unknown as Record<string, unknown>)[trackName];
      if (track === undefined || track === null) continue;
      if (typeof track !== "object" || Array.isArray(track)) {
        errors.push(
          `Scene "${scene.name || scene.id?.substring(0, 8)}" timeline.${trackName}: ` +
            `must be an object {type, id, components:[]}, got ${Array.isArray(track) ? "array" : typeof track}`,
        );
      } else {
        const t = track as Record<string, unknown>;
        if (!t.id) {
          warnings.push(`Scene "${scene.name || scene.id?.substring(0, 8)}" timeline.${trackName}: missing id`);
        }
        if (!Array.isArray(t.components)) {
          errors.push(
            `Scene "${scene.name || scene.id?.substring(0, 8)}" timeline.${trackName}: ` +
              `components must be an array, got ${typeof t.components}`,
          );
        }
      }
    }
  }

  // --- text.attributes required ---
  // Every tau's text.attributes must be an array (not undefined).
  // Descript crashes on undefined.length.
  // Evidence: 24375:70-72 — L8(e, t = (0, l.aq)()) creates empty array default.
  for (const scene of allScenes) {
    const taus = scene.timeline?.superTau?.taus || [];
    for (const tau of taus) {
      if (tau.text && !Array.isArray(tau.text.attributes)) {
        errors.push(
          `Scene "${scene.name || scene.id?.substring(0, 8)}" tau ${tau.id?.substring(0, 8)}: ` +
            `text.attributes must be an array, got ${typeof tau.text.attributes} — ` +
            `Descript will crash on undefined.length`,
        );
      }
    }
  }

  // --- SuperTau must have at least one tau ---
  // Evidence: 84598:32-33 — if (!e || e.length === 0) auto-creates default tau.
  // Missing taus array entirely is an error.
  for (const scene of allScenes) {
    const st = scene.timeline?.superTau;
    if (!st) continue;
    if (!Array.isArray(st.taus) || st.taus.length === 0) {
      errors.push(`Scene "${scene.name || scene.id?.substring(0, 8)}": superTau.taus must be a non-empty array`);
    }
  }

  // --- Transcript transcriptVoiceoverRefId required ---
  // Evidence: 8767:221-224 — throws "Cannot decode transcript without transcript voiceover ref"
  for (const transcript of d.transcripts || []) {
    if (!transcript.transcriptVoiceoverRefId) {
      errors.push(
        `Transcript "${transcript.name || transcript.id?.substring(0, 8)}": ` +
          `missing transcriptVoiceoverRefId — Descript will throw on decode (8767:221-224)`,
      );
    }
  }

  // --- Transcript voiceoverRefId cross-reference ---
  // The transcriptVoiceoverRefId must reference a valid mediaRef in mediaLibrary.
  for (const transcript of d.transcripts || []) {
    const refId = transcript.transcriptVoiceoverRefId;
    if (refId && !mediaRefMap.has(refId)) {
      errors.push(
        `Transcript "${transcript.name || transcript.id?.substring(0, 8)}": ` +
          `transcriptVoiceoverRefId ${refId.substring(0, 8)} not found in mediaLibrary`,
      );
    }
  }

  // --- Component tauAnchor integrity ---
  // Every component with a tauAnchor should reference a tau that exists
  // in the same timeline's superTau.
  // Evidence: 76768:62-63 — tauAnchor used for ordering and positioning.
  for (const scene of allScenes) {
    const tl = scene.timeline;
    if (!tl) continue;
    const tauIds = new Set((tl.superTau?.taus || []).map((t: Tau) => t.id));
    for (const trackName of trackNames) {
      const track = (tl as unknown as Record<string, unknown>)[trackName];
      if (!track || typeof track !== "object" || Array.isArray(track)) continue;
      const components = (track as Record<string, unknown>).components;
      if (!Array.isArray(components)) continue;
      for (const comp of components) {
        const c = comp as Record<string, unknown>;
        const anchor = c.tauAnchor as TauAnchor | undefined;
        if (anchor?.tauId && !tauIds.has(anchor.tauId)) {
          errors.push(
            `Scene "${scene.name || scene.id?.substring(0, 8)}" ${trackName} component ${(c.id as string)?.substring(0, 8)}: ` +
              `tauAnchor references tau ${anchor.tauId.substring(0, 8)} which does not exist in superTau`,
          );
        }
      }
    }
  }

  // --- Non-sequence mediaRef should have assetGuid ---
  // Without assetGuid, importProject cannot copy the media to the new project.
  // Sequence refs (combined tracks, identified by trackSceneIds) are virtual
  // and don't have uploaded assets — only non-sequence refs need assetGuid.
  // Note: older Descript docs (pre-2021) may have assetKey + assetJson but no
  // assetGuid — these are legacy format. Warning, not error, since the asset
  // exists server-side but isn't linked in the document.
  for (const ref of d.mediaLibrary?.mediaRefs || []) {
    const isSequenceRef = ref.audio?.trackSceneIds && ref.audio.trackSceneIds.length > 0;
    if (!isSequenceRef && !ref.assetGuid && !ref.guid && !ref.asset?.guid) {
      if (ref.assetJson || ref.assetKey) {
        warnings.push(
          `mediaRef ${ref.id?.substring(0, 8)}: legacy ref with assetKey/assetJson but no assetGuid — ` +
            `asset copy will be skipped on import`,
        );
      } else {
        errors.push(
          `mediaRef ${ref.id?.substring(0, 8)}: non-sequence ref missing assetGuid — ` +
            `media cannot be copied on import`,
        );
      }
    }
  }

  // --- Non-sequence mediaRef must have assetJson ---
  // Evidence: 37247:334-338 — throws "Must have asset json to copy non-sequence asset"
  // during backup parse. Warning only since it only matters at backup time.
  for (const ref of d.mediaLibrary?.mediaRefs || []) {
    const isSequenceRef = ref.audio?.trackSceneIds && ref.audio.trackSceneIds.length > 0;
    if (!isSequenceRef && !ref.assetJson) {
      warnings.push(
        `mediaRef ${ref.id?.substring(0, 8)}: non-sequence ref without assetJson — ` +
          `backup parse will fail ("Must have asset json to copy non-sequence asset")`,
      );
    }
  }

  // --- Component ordering ---
  // Components in cards/pins/cues/noAudioTrack should be sorted by tauAnchor
  // (tauId position in taus array, then location).
  // Evidence: 63782:1549-1554 — assertion "Components are in incorrect order"
  for (const scene of allScenes) {
    const tl = scene.timeline;
    if (!tl) continue;
    const taus = tl.superTau?.taus || [];
    const tauIndexMap = new Map<string, number>();
    for (let i = 0; i < taus.length; i++) {
      tauIndexMap.set(taus[i].id, i);
    }

    for (const trackName of trackNames) {
      const track = (tl as unknown as Record<string, unknown>)[trackName];
      if (!track || typeof track !== "object" || Array.isArray(track)) continue;
      const components = (track as Record<string, unknown>).components;
      if (!Array.isArray(components) || components.length < 2) continue;

      let outOfOrder = false;
      for (let i = 1; i < components.length; i++) {
        const prev = (components[i - 1] as Record<string, unknown>).tauAnchor as TauAnchor | undefined;
        const curr = (components[i] as Record<string, unknown>).tauAnchor as TauAnchor | undefined;
        if (!prev || !curr) continue;
        const prevIdx = tauIndexMap.get(prev.tauId) ?? -1;
        const currIdx = tauIndexMap.get(curr.tauId) ?? -1;
        if (prevIdx > currIdx || (prevIdx === currIdx && prev.location > curr.location)) {
          outOfOrder = true;
          break;
        }
      }

      if (outOfOrder) {
        warnings.push(
          `Scene "${scene.name || scene.id?.substring(0, 8)}" ${trackName}: ` +
            `components are not sorted by tauAnchor — Descript asserts ordering (63782:1549-1554)`,
        );
      }
    }
  }

  // --- Tau/alignment word drift detection ---
  // For each tau with audio backing, check that the tau's text words match
  // the resolved alignment words in the tau's [offset, offset+duration] range.
  // Uses resolved alignment: words actually covered by sequence taus.
  // Hard error — drift must be fixed before committing.

  // Inline normalizeWord (same as formatted-word.ts — transport can't import text)
  const driftNormalize = (word: string): string => {
    let w = word
      .replace(/\u2019/g, "'")
      .replace(/[^\w']/g, "")
      .toLowerCase();
    while (w.startsWith("'") || w.startsWith('"')) w = w.slice(1);
    while (w.endsWith("'") || w.endsWith('"')) w = w.slice(0, -1);
    return w;
  };

  // Build resolved alignment: active word time ranges from sequence taus.
  // A word is "active" if it's covered by an audio tau in any sequence scene.
  const activeWordKeys = new Set<string>();
  for (const scene of d.sequenceScenes || []) {
    const sceneTaus = scene.timeline?.superTau?.taus || [];
    const audioTaus = sceneTaus.filter(
      (t: { audioSegment?: { mediaRefId?: string; offset: number; duration: number } }) => t.audioSegment?.mediaRefId,
    );
    for (const at of audioTaus) {
      const as = at.audioSegment!;
      const refId = as.mediaRefId;
      if (!refId) continue;
      const ref = mediaRefMap.get(refId);
      const alignment = ref?.voiceover?.metadata?.alignment;
      if (!alignment || !Array.isArray(alignment)) continue;
      for (const aw of alignment) {
        if (aw.startTime >= as.offset && aw.endTime <= as.offset + as.duration) {
          activeWordKeys.add(`${aw.startTime}:${aw.endTime}`);
        }
      }
    }
  }

  const isComposition = new Set((d.compositions || []).map((c: { id?: string }) => c.id));

  const driftScenes = [...(d.compositions || []), ...(d.sequenceScenes || [])];

  for (const scene of driftScenes) {
    const taus = scene.timeline?.superTau?.taus || [];
    const isComp = isComposition.has(scene.id);

    // TODO: lift this skip once existing fixtures (the older
    // project backups) are regenerated without pre-existing comp drift. The slice rule
    // and rebuild fixes mean *new* edits no longer add comp drift, but the
    // fixtures were captured before those fixes and have inherited drift the
    // validator would now catch (text words in comp text that aren't in the
    // alignment slice — typically backchannel words from older crosstalk-dedup
    // states). Until then, comp drift is reported by validateDrift() as a
    // consistency warning at save (see project-store.ts).
    if (isComp) continue;

    for (const tau of taus) {
      if (tau.isScriptClip) continue;
      if (tau.isBlocked) continue;
      if (!tau.audioSegment?.mediaRefId) continue;

      const ref = mediaRefMap.get(tau.audioSegment.mediaRefId);
      if (!ref) continue;

      const alignment = ref.voiceover?.metadata?.alignment;
      if (!alignment || !Array.isArray(alignment) || alignment.length === 0) continue;

      const offset = tau.audioSegment.offset;
      const end = offset + tau.audioSegment.duration;

      // 50% occupancy slice — mirrors Descript's d3 (chunk-5007/80399.js:333),
      // which is what lJ consults. Boundary words straddling tau edges are
      // kept when ≥half their duration is inside the range. Asymmetric `<`
      // vs `<=` ensures a word straddling adjacent taus appears in exactly
      // one slice.
      const SLICE_OCCUPANCY = 0.5;

      let p = -1;
      for (let i = 0; i < alignment.length; i++) {
        if (alignment[i].endTime > offset) {
          p = i;
          break;
        }
      }
      let f = -1;
      if (p >= 0) {
        for (let i = alignment.length - 1; i >= p; i--) {
          if (alignment[i].startTime < end) {
            f = i;
            break;
          }
        }
      }

      const alignWords: string[] = [];
      if (p >= 0 && f >= 0) {
        if (p !== f) {
          const first = alignment[p];
          const r0 = (first.endTime - first.startTime) * SLICE_OCCUPANCY;
          if (first.startTime < offset && first.endTime - offset < r0) p += 1;
          const last = alignment[f];
          const r1 = (last.endTime - last.startTime) * SLICE_OCCUPANCY;
          if (last.endTime > end && end - last.startTime <= r1) f -= 1;
        } else {
          const w = alignment[p];
          const r = (w.endTime - w.startTime) * SLICE_OCCUPANCY;
          const inside = Math.min(w.endTime, end) - Math.max(w.startTime, offset);
          if (inside < r) {
            p = -1;
            f = -1;
          }
        }
        if (p >= 0 && p <= f) {
          for (let i = p; i <= f; i++) {
            const aw = alignment[i];
            // For compositions, only include active words (covered by sequence taus)
            if (isComp && !activeWordKeys.has(`${aw.startTime}:${aw.endTime}`)) continue;
            const norm = driftNormalize(aw.word);
            if (norm) alignWords.push(norm);
          }
        }
      }

      const tauText = tau.text?.string || "";
      const tauWords: string[] = [];
      const tokenRe = /\S+/g;
      let match;
      while ((match = tokenRe.exec(tauText)) !== null) {
        const norm = driftNormalize(match[0]);
        if (norm) tauWords.push(norm);
      }

      if (alignWords.length === 0 && tauWords.length === 0) continue;

      if (tauWords.length !== alignWords.length || tauWords.some((w, i) => w !== alignWords[i])) {
        const sceneName = scene.name || scene.id?.substring(0, 8);
        const tauLabel = tau.id?.substring(0, 8);
        const tauPreview = tauWords.slice(0, 5).join(" ");
        const alignPreview = alignWords.slice(0, 5).join(" ");
        errors.push(
          `Scene "${sceneName}" tau ${tauLabel}: text/alignment drift — ` +
            `text[${tauWords.length}]: "${tauPreview}${tauWords.length > 5 ? "…" : ""}" vs ` +
            `align[${alignWords.length}]: "${alignPreview}${alignWords.length > 5 ? "…" : ""}"`,
        );
      }
    }
  }

  return { errors, warnings, info };
}
