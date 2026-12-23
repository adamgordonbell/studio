/**
 * app-validate.ts — would the Descript app accept this document?
 *
 * A PORT of the app's own `Documents.validate`, not the app's code. Ported from the web build
 * 157.0.13 (document version 153.0.1, 2026-12-18; `reference/build-2026-12-18-157.0.13/`), where
 * it is module 695141 `tf`. The names in brackets below are that build's module and export. The
 * port is checked against the app's code itself by test/app-validate-oracle.test.ts, which runs
 * when a copy of the build's bundles is named in DESCRIPT_APP_BUNDLES.
 *
 * What the app checks, in its order, and what each function here ports:
 *   1. ids and references                  `referenceProblems`   716471 `K` → 637615 `t` → 431629 `tf`
 *   2. storyboard compositions and layers  `storyboardProblems`  161114 `tf`, 990643 `me`
 *   3. component order, compositions only  `componentProblems`   745745 `getAreComponentsOrdered`
 *   4. text against alignment, all scenes  `alignmentProblems`   745745 `tausAndDataBasic` → 586347 `dA`
 *
 * The app throws at the first problem; `appWouldReject` lists all of them, the app's first one
 * first, and `appProblems` lists them with the object each is about. Where the
 * app runs this (on load it only logs; on an edit, a merge or an encode it throws), and what it does not check: docs/document-format.md, "What the app checks".
 *
 * Not ported: the test of whether AI speech is current. A clip that plays generated speech, or
 * typed text waiting for it (`isScratchText`), is never reported here; the app reports one whose
 * speech is current and whose text does not pair.
 *
 * PURE: imports types, the scene walk and the reference table, so any
 * layer (transport included) can use it.
 */

import { notBefore } from "./no-new.js";
import type { DescriptDocument } from "./types.js";
import { NO_WORD, clipsOf, componentTime, hasNonBlank, hasWordChar, isScratchText, near, playsAudio, refLookup, segmentOf, tausOf, track, type AppClip, type RawRef, type RawScene, type RawTau, type RefOf } from "./app-clips.js";
import { ORDERED_TRACKS, inOrder, orderKey } from "./component-order.js";
import { APP_DOCUMENT, walkIds } from "./doc-references.js";
import { ALL_SCENES, documentScenes, type SceneKind } from "./doc-scenes.js";
import { mustGet } from "./maps.js";

/** One reason the app would reject the document. */
export interface AppProblem {
  /** "text" for clip text that is not its alignment's words */
  kind: string;
  /** the same for the same problem in an earlier or later version of the document */
  key: string;
  /** the object it is about: a clip, a scene, or the id that is shared or missing */
  id: string;
  /** starts with the app's own words */
  message: string;
}
const problem = (kind: string, id: string, message: string): AppProblem => ({ kind, key: `${kind}:${id}`, id, message });

// ─── 1. Ids and references ──────────────────────────────────────────────────

interface IdUse {
  entities: { type: string; sharedOk: boolean }[];
  refs: { types: string[]; weak: boolean; at: string }[];
}

/** Every id the document declares or names. A reference is kept once per id, type and kind. */
function idUses(doc: unknown): Map<string, IdUse> {
  const uses = new Map<string, IdUse>();
  const seenRefs = new Set<string>();
  // most references are a word's speaker: the same few ids at the same place in the table
  const seenAt = new Map<object, Set<string>>();
  const useOf = (id: string): IdUse => {
    let u = uses.get(id);
    if (!u) uses.set(id, (u = { entities: [], refs: [] }));
    return u;
  };
  walkIds(APP_DOCUMENT, doc, (decl, id, _holder, _key, path) => {
    if (decl.kind === "entity") {
      useOf(id).entities.push({ type: decl.type, sharedOk: decl.sharedOk });
      return;
    }
    let at = seenAt.get(decl);
    if (!at) seenAt.set(decl, (at = new Set()));
    if (at.has(id)) return;
    at.add(id);
    const key = `${id}\0${decl.types.join("|")}\0${decl.weak}`;
    if (seenRefs.has(key)) return;
    seenRefs.add(key);
    useOf(id).refs.push({ types: decl.types, weak: decl.weak, at: path.join(">") });
  });
  return uses;
}

/** [716471 `K`, 431629 `tf`] Two objects with one id, a reference to nothing, or a reference to
 *  an object of the wrong type. The app reports all of these in one error. */
function referenceProblems(doc: unknown): AppProblem[] {
  const out: AppProblem[] = [];
  for (const [id, { entities, refs }] of idUses(doc)) {
    if (entities.length > 1 && !entities.every((e) => e.sharedOk)) {
      const types = [...new Set(entities.map((e) => e.type))].sort().join(" and ");
      out.push(problem("shared id", id, `Multiple ${types} objects with the same id: ${id}`));
    } else if (entities.length > 0) {
      const type = entities[0].type;
      for (const r of refs) {
        if (!r.types.includes(type)) out.push(problem("reference type", id, `Invalid reference type ${r.types.join(" | ")}, expected ${type}, location: ${r.at}`));
      }
    } else if (refs.some((r) => !r.weak)) {
      const types = [...new Set(refs.map((r) => r.types.join(" | ")))].join(" || ");
      out.push(problem("missing", id, `Missing ${types} object with id: ${id}, referenced from: ${refs.map((r) => r.at).join(", ")}`));
    }
  }
  return out;
}

// ─── 2 and 3. Storyboard compositions, component order ──────────────────────

/** [745745 `getAreComponentsOrdered`, 657115 `gP`] */
function componentProblems(scene: RawScene, clips: AppClip[]): AppProblem[] {
  const byId = new Map(clips.map((c) => [c.tau.id, c]));
  const out: AppProblem[] = [];
  for (const name of ORDERED_TRACKS) {
    const components = track(scene, name)?.components;
    // A migration gives every scene the legacy track, so a document without that one is not reported.
    if (!components) {
      if (name !== "LEGACY_voiceoverMetadataTrack") out.push(problem(`no ${name}`, scene.id, `Cannot read properties of undefined (reading 'components'): ${label(scene)} has no ${name} track`));
      continue;
    }
    // One with no nudge has no time either: the app divides `undefined`.
    const keys = components.map((c) => (c.offsetFromBaseTime === undefined ? undefined : orderKey(c, byId)));
    for (let i = 1; i < components.length; i++) {
      const [prev, cur] = [keys[i - 1], keys[i]];
      const ok = prev && cur && inOrder(prev, cur);
      if (!ok) {
        out.push(problem(`order of ${name}`, scene.id, `Components are in incorrect order: ${label(scene)} ${name}[${i - 1}] and [${i}]`));
        break;
      }
    }
  }
  return out;
}

/** [161114 `oA`] Every composition starts with a card on its first clip, and no card holds one
 *  avatar twice [161114 `validateNoDuplicateAvatarCardLayers`]. */
function cardProblems(scene: RawScene, clips: AppClip[]): AppProblem[] {
  const out: AppProblem[] = [];
  const cards = track(scene, "cards")?.components ?? [];
  const card = cards.at(0);
  const first = clips.at(0);
  if (first && !card) out.push(problem("no card", scene.id, `Composition has tau but no card: ${label(scene)}`));
  if (first && card) {
    const { tauId, location } = card.tauAnchor;
    const atStart = tauId === first.tau.id && location === 0 && near(Math.max(0, componentTime(first, card) + card.offsetFromAnchor), 0);
    if (!atStart) out.push(problem("first card", scene.id, `First card boundary is not at composition start: ${label(scene)}`));
  }
  for (const c of cards) {
    const avatars = (c.layers ?? []).filter((l) => l.type === "avatar").map((l) => l.avatarId as string);
    const twice = avatars.find((a, i) => avatars.indexOf(a) !== i);
    if (twice !== undefined) out.push(problem("avatar twice", c.id ?? scene.id, `Duplicate avatar card layer present for avatar id: ${twice}`));
  }
  return out;
}

/** [990643 `me`] A pinned layer with nothing in it. */
function isPlaceholderPin(scene: RawScene, refs: RefOf): boolean {
  const isGap = (t: RawTau) => !!t.audioSegment && t.audioSegment.mediaRefId === undefined && t.visual === undefined;
  const clip = tausOf(scene).find((t) => !isGap(t) && (t.audioSegment !== undefined || hasNonBlank(t.text.string)));
  if (!clip) return true;
  if (clip.visual) return false;
  const s = segmentOf(clip);
  const r: RawRef | undefined = s?.mediaRefId === undefined ? undefined : refs(s.mediaRefId);
  return !s || !r || !(r.image || (r.video && s.channels !== "audio") || (r.audio && playsAudio(s)));
}

/** The compositions the app's card check reaches: those listed in the composition folder. */
function* folderCompositions(doc: DescriptDocument): Generator<string> {
  type Item = { id: string; type: string; items?: Item[] };
  const walk = function* (f: { items?: Item[] }): Generator<string> {
    for (const item of f.items ?? []) {
      if (item.type === "composition") yield item.id;
      else if (item.type === "folder") yield* walk(item);
    }
  };
  yield* walk((doc.rootCompositionFolder ?? doc.rootFolder ?? {}) as { items?: Item[] });
}

// ─── 4. Text against alignment ──────────────────────────────────────────────

/** [586347 `dA`] A clip's text is not the words its media's alignment has there. A struck clip
 *  (`isBlocked`) is checked like any other, and `isScriptClip` is not read. */
function alignmentProblems(scene: RawScene, clips: AppClip[]): AppProblem[] {
  const out: AppProblem[] = [];
  for (const { tau, slice, mismatch, ref: r } of clips) {
    if (r?.voiceover && !r.voiceover.metadata) {
      out.push(problem("no metadata", r.id, `Cannot read properties of undefined (reading 'alignment'): media ${r.id} has a voiceover with no metadata`));
      continue;
    }
    if (tau.ignoreAlignment || segmentOf(tau)?.isFreezeFrame || !r?.voiceover?.metadata?.alignment) continue;
    if (isScratchText(tau, r) || (tau.overdubInfo?.state !== undefined && tau.overdubInfo.state !== "done")) continue;
    if (!slice?.length && !hasWordChar(tau.text.string)) continue;
    if (slice && !mismatch) continue;
    const why = mismatch ?? "text on a clip that plays no sound";
    const error = why.startsWith(NO_WORD) ? NO_WORD : "Document has corrupt text/audio alignment data";
    out.push(problem("text", tau.id, `${error}: ${label(scene)} tau ${tau.id} @ ${tau.audioSegment?.offset.toFixed(2)}s: ${why}`));
  }
  return out;
}

const label = (scene: RawScene): string => `${scene.type ?? "scene"} "${scene.name ?? scene.id}"`;

// ─── The whole check ────────────────────────────────────────────────────────

/** Every reason the app would call this document invalid, in the app's order; empty when it would
 *  accept it. The claim in `doc.validity` is not read: the current app does not. */
export function appProblems(doc: DescriptDocument): AppProblem[] {
  try {
    const problems = referenceProblems(doc);
    const refs = refLookup(doc);
    const scenesOf = (...kinds: SceneKind[]) => documentScenes(doc, kinds).map((s) => s.scene as unknown as RawScene);
    const scenes = scenesOf(...ALL_SCENES);
    const clips = new Map(scenes.map((s) => [s, clipsOf(s, refs)]));
    const clipsIn = (s: RawScene) => mustGet(clips, s, "clips");
    const compositions = scenesOf("composition");
    if (doc.isStoryboard) {
      const byId = new Map(compositions.map((c) => [c.id, c]));
      for (const id of folderCompositions(doc)) {
        const c = byId.get(id);
        if (c) problems.push(...cardProblems(c, clipsIn(c)));
      }
      for (const p of scenesOf("pin")) {
        if (isPlaceholderPin(p, refs)) problems.push(problem("empty pin", p.id, `Placeholder track types are deprecated. Invalid track: ${p.id}`));
      }
    }
    for (const c of compositions) problems.push(...componentProblems(c, clipsIn(c)));
    for (const s of scenes) problems.push(...alignmentProblems(s, clipsIn(s)));
    return problems;
  } catch (e) {
    // The app does the same: whatever its check throws, the document is invalid.
    const why = e instanceof Error ? e.message : String(e);
    return [problem("unreadable", why, `The document cannot be read: ${why}`)];
  }
}

/** Those the document has beyond what it had `before`: what a save or an edit is held to, since a project
 *  the app rejects today can still be repaired one step at a time. Counted (lib/no-new.ts). */
export const newAppProblems = (doc: DescriptDocument, before: readonly AppProblem[]): AppProblem[] => notBefore(appProblems(doc), before, (p) => p);

/** Would the Descript app reject this document? Each reason, in words; empty for no. */
export const appWouldReject = (doc: DescriptDocument): string[] => appProblems(doc).map((p) => p.message);
