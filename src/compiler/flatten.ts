// Flatten pass: Phrase[] → Timeline
// Converts phrase-shaped compiler output into flat lists of tokens and actions.

import {
  cameraEqual,
  type Phrase,
  type Token,
  type Timeline,
  type FlatAction,
  type Directives,
  type CameraDirective,
  type VideoMask,
} from "../types/timeline";
import { VERB_REGISTRY, parseCueArgs } from "../verb-registry";

/** Keys from Directives that produce typed verb actions. */
const TRACKED_KEYS = ["camera", "captions", "captionStyle", "logo", "themeName", "active", "switch"] as const;

/** State a key reverts to when a phrase leaves it unset after an earlier phrase set it
 *  (e.g. `fullscreen` turns captions off for its own phrase only). */
const UNSET_DEFAULTS: Partial<Record<(typeof TRACKED_KEYS)[number], unknown>> = { captions: "on" };

function directiveValueEqual(key: string, a: unknown, b: unknown): boolean {
  if (key === "camera") return cameraEqual(a as CameraDirective | undefined, b as CameraDirective | undefined);
  return a === b;
}

/** Emit a typed FlatAction for a changed directive key. */
function emitDirectiveAction(startMs: number, key: string, value: unknown): FlatAction {
  switch (key) {
    case "camera":
      return { verb: "camera", startMs, ...(value as CameraDirective) };
    case "active":
    case "switch": {
      // The directive string (`> active main pip=head pos=br`) is the cue's args minus the anchor:
      // tokenize it and build the action with the verb's own toAction, so `> [n]: active …` and
      // `> active …` can't parse differently. pad= was already lifted off by the compiler.
      const { anchor: _anchor, verb, ...fields } = VERB_REGISTRY[key].toAction("^", parseCueArgs(value as string));
      return { verb, startMs, ...fields };
    }
    case "captions":
      return { verb: "captions", startMs, state: value as "on" | "off" };
    case "captionStyle": {
      // like active: the directive string is the cue's args, built by the verb's own toAction
      const {
        anchor: _anchor,
        verb,
        ...fields
      } = VERB_REGISTRY.captionStyle.toAction("^", parseCueArgs(value as string));
      return { verb, startMs, ...fields };
    }
    case "themeName":
      return { verb: "theme", startMs, name: value as string };
    case "logo":
      return { verb: "logo", startMs, src: value as string };
    default:
      return { verb: key, startMs };
  }
}

export function flatten(
  phrases: Phrase[],
  videos: Record<string, string>,
  durationMs: number,
  mask?: string,
  masks?: Record<string, VideoMask>,
): Timeline {
  const allTokens: Token[] = [];
  const allActions: FlatAction[] = [];
  const phraseBreakMs: number[] = [];

  let prevDirectives: Directives = {};
  let changedMidPhrase = new Set<string>();

  // Emit initial directive state at time 0 for directives that are set before
  // the first phrase (e.g. `> active head` at the top of the script).
  // This ensures the planner knows the starting state even if the first phrase
  // also has a cue-based override that fires later.
  if (phrases.length > 0) {
    const firstPhrase = phrases[0];
    for (const key of TRACKED_KEYS) {
      const val = firstPhrase.directives[key];
      if (val !== undefined) {
        const action = emitDirectiveAction(firstPhrase.startMs, key, val);
        // Map tracked key back to raw directive name for pad lookup
        const padKey = key === "captionStyle" ? "caption-style" : key === "themeName" ? "theme" : key;
        const padMs = firstPhrase.directivePads?.[padKey];
        if (padMs != null) action.padStart = padMs;
        allActions.push(action);
      }
    }
    // Initialize prevDirectives so the diff loop doesn't re-emit first-phrase directives
    prevDirectives = firstPhrase.directives;
  }

  for (const phrase of phrases) {
    // Tokens: already globally timed, just concatenate
    allTokens.push(...phrase.tokens);
    // Record phrase boundary for caption pagination
    if (phrase.tokens.length > 0) {
      phraseBreakMs.push(phrase.tokens[phrase.tokens.length - 1].endMs);
    }

    // Actions: resolve anchor to get startMs
    const phraseActions: FlatAction[] = [];
    for (const action of phrase.actions) {
      let actionStartMs: number;
      let anchorEndMs: number | undefined;

      if (action.anchor === "^") {
        // Phrase-start anchor: use phrase startMs
        actionStartMs = phrase.startMs;
      } else {
        const anchor = phrase.anchors.find((a) => a.index === action.anchor);
        if (!anchor) continue;
        actionStartMs = anchor.startMs;
        anchorEndMs = anchor.endMs;
      }

      const { anchor: _anchor, ...rest } = action;
      const flatAction: FlatAction = {
        ...rest,
        startMs: actionStartMs,
        ...(anchorEndMs != null ? { endMs: anchorEndMs } : {}),
      };

      allActions.push(flatAction);
      phraseActions.push(flatAction);
    }

    // Directive changes: diff against previous phrase, emit typed verb actions.
    // Skip keys that already have a cue-based action in this phrase (avoids duplicates
    // when persistent verbs are used as anchored cues) — UNLESS the directive value
    // also changed from the previous phrase (meaning the directive sets the initial
    // state and the cue overrides it mid-phrase; both need to fire).
    const cueVerbs = new Set<string>(phrase.actions.map((a) => a.verb));
    // the verb a cue's action carries for each key (`> [n]: caption-style …` builds a `captionStyle` action)
    const TRACKED_KEY_TO_CUE_VERB: Record<string, string> = {
      themeName: "theme",
    };
    for (const key of TRACKED_KEYS) {
      const cueVerb = TRACKED_KEY_TO_CUE_VERB[key] ?? key;
      const prevVal = prevDirectives[key];
      const currVal = phrase.directives[key] ?? (prevVal !== undefined ? UNSET_DEFAULTS[key] : undefined);
      // a cue changed this key partway through the last phrase: this phrase's value is a change even when it
      // equals what the last phrase started with (`> [1]: camera slowZoom`, then `> [^]: camera static`)
      if ((!directiveValueEqual(key, prevVal, currVal) || changedMidPhrase.has(key)) && currVal !== undefined) {
        // a cue in this phrase sets the key too: skip only a repeat of the last value (it was changed mid-phrase
        // last time), never a new one, or `> camera static` over a paragraph with `> [2]: camera punch` was lost
        if (cueVerbs.has(cueVerb) && directiveValueEqual(key, prevVal, currVal)) continue;
        const action = emitDirectiveAction(phrase.startMs, key, currVal);
        // Map tracked key back to raw directive name for pad lookup
        const padKey = key === "captionStyle" ? "caption-style" : key === "themeName" ? "theme" : key;
        const padMs = phrase.directivePads?.[padKey];
        if (padMs != null) action.padStart = padMs;
        // a cue in this phrase sets the key at or before this restatement fires (a cut on the paragraph's first
        // word): the restatement would land on top of it at the same instant and undo it, so it is left out
        const firesAt = (a: FlatAction) => a.startMs + (typeof a.padStart === "number" ? a.padStart : 0);
        if (phraseActions.some((a) => a.verb === cueVerb && firesAt(a) <= firesAt(action))) continue;
        allActions.push(action);
      }
    }
    prevDirectives = phrase.directives;
    changedMidPhrase = new Set(TRACKED_KEYS.filter((k) => cueVerbs.has(TRACKED_KEY_TO_CUE_VERB[k] ?? k)));
  }

  return {
    durationMs,
    videos,
    ...(mask ? { mask } : {}),
    ...(masks ? { masks } : {}),
    tokens: allTokens,
    actions: allActions,
    phraseBreakMs,
  };
}
