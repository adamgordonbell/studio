// Resolver: ScriptAST + transcript → Timeline
// Walks the AST, matches words to transcript, builds typed output.

import { MATTE_NAMES } from "../compositor/matte";
import type { CompilerTimeline, Phrase, Token, Anchor, Action, Directives, CameraDirective } from "../types/timeline";
import { parseDepthMove, PUSH_AMOUNT } from "../types/timeline";
import type { ScriptAST, AudioSegment, VideoDeclaration, CueNode } from "./ast";
import { VERB_REGISTRY, applyVerbAlias, parseCueArgs, verbKey } from "../verb-registry";
import type { Args, VerbDef } from "../verb-registry";
import { isLibrarySound, libraryNames } from "../sfx/library";
import { normalizeWord } from "./sync";

// --- Transcript caption type (from Whisper) ---

export interface TranscriptCaption {
  text: string;
  startMs: number;
  endMs: number;
  timestampMs: number;
  confidence: number;
}

// --- Extract spoken words from AST segments ---

interface ExtractedWord {
  text: string;
  displayText?: string;
  /** Group IDs for which this word is the first (anchor) word — one anchor created per entry */
  anchorForGroupIds: number[];
  boldGroupId?: number;
  italicGroupId?: number;
  underlineGroupId?: number;
  codeGroupId?: number;
  /** Inside a `*star*` range: a keyword in the captions (no anchor) */
  keyword?: boolean;
  /** True for the first word of a rewrite segment */
  isRewriteAnchor?: boolean;
}

/** Map from group ID to explicit anchor index (from **word**[N] syntax) */
type ExplicitIndexMap = Map<number, number>;

const REMOVED_DIRECTIVES = new Set(["panel", "heading", "source"]);

/**
 * A word's `*keyword*` stars: a star before it opens a keyword range, a star after it (before any closing
 * punctuation: `*Malcolm*.`) closes one. The word comes back without them. `**` is bold and never reaches here.
 */
export function keywordStars(raw: string): { word: string; open: boolean; close: boolean } {
  let word = raw;
  const open = word.startsWith("*");
  if (open) word = word.slice(1);
  const m = /\*([^\w*]*)$/.exec(word);
  const close = m !== null;
  if (m) word = word.slice(0, m.index) + m[1];
  return { word, open, close };
}

function extractWordsFromSegments(
  segments: AudioSegment[],
  nextGroupId: number,
): { words: ExtractedWord[]; nextGroupId: number; explicitIndices: ExplicitIndexMap } {
  const words: ExtractedWord[] = [];
  let groupId = nextGroupId;
  const explicitIndices: ExplicitIndexMap = new Map();

  let inBold = false,
    inItalic = false,
    inUnderline = false,
    inCode = false;
  let boldGroupId: number | undefined,
    italicGroupId: number | undefined,
    underlineGroupId: number | undefined,
    codeGroupId: number | undefined;
  // Track the most recently closed bold group ID for explicit-index binding
  let lastClosedBoldGroupId: number | undefined;
  // Track whether we've seen the first word for each open range group
  const firstWordSeen = new Set<number>();
  // a `*keyword*` range: single stars around one or more words (the grammar leaves single stars in the text)
  let inKeyword = false;

  for (const seg of segments) {
    switch (seg.type) {
      case "bold-marker":
        if (!inBold) {
          boldGroupId = ++groupId;
          lastClosedBoldGroupId = undefined;
        } else {
          lastClosedBoldGroupId = boldGroupId;
        }
        inBold = !inBold;
        break;
      case "italic-marker":
        if (!inItalic) {
          italicGroupId = ++groupId;
        }
        inItalic = !inItalic;
        break;
      case "underline-marker":
        if (!inUnderline) {
          underlineGroupId = ++groupId;
        }
        inUnderline = !inUnderline;
        break;
      case "code-marker":
        if (!inCode) {
          codeGroupId = ++groupId;
        }
        inCode = !inCode;
        break;
      case "explicit-index":
        // Bind explicit index to the most recently closed bold group
        if (lastClosedBoldGroupId != null) {
          explicitIndices.set(lastClosedBoldGroupId, seg.index);
          lastClosedBoldGroupId = undefined;
        }
        break;
      case "text": {
        lastClosedBoldGroupId = undefined;
        const rawWords = seg.value.split(/\s+/).filter((w) => w.length > 0);
        for (const raw of rawWords) {
          if (/^\*+$/.test(raw)) continue; // a star standing alone (`5 * 3`) is not a keyword's
          const star = keywordStars(raw);
          const w = star.word;
          if (star.open) inKeyword = true;
          const keyword = inKeyword;
          if (star.close) inKeyword = false;
          if (w === "") continue;
          const anchorForGroupIds: number[] = [];
          if (inBold && !firstWordSeen.has(boldGroupId!)) {
            firstWordSeen.add(boldGroupId!);
            anchorForGroupIds.push(boldGroupId!);
          }
          if (inItalic && !firstWordSeen.has(italicGroupId!)) {
            firstWordSeen.add(italicGroupId!);
            anchorForGroupIds.push(italicGroupId!);
          }
          if (inUnderline && !firstWordSeen.has(underlineGroupId!)) {
            firstWordSeen.add(underlineGroupId!);
            anchorForGroupIds.push(underlineGroupId!);
          }
          words.push({
            text: w,
            anchorForGroupIds,
            boldGroupId: inBold ? boldGroupId : undefined,
            italicGroupId: inItalic ? italicGroupId : undefined,
            underlineGroupId: inUnderline ? underlineGroupId : undefined,
            codeGroupId: inCode ? codeGroupId : undefined,
            ...(keyword ? { keyword: true } : {}),
          });
        }
        break;
      }
      case "rewrite": {
        lastClosedBoldGroupId = undefined;
        const spokenWords = seg.spoken.split(/\s+/).filter((w) => w.length > 0);
        const shown = seg.shown;
        for (let i = 0; i < spokenWords.length; i++) {
          words.push({
            text: spokenWords[i],
            displayText: i === 0 ? shown : "",
            anchorForGroupIds: [],
            isRewriteAnchor: i === 0,
          });
        }
        break;
      }
    }
  }

  return { words, nextGroupId: groupId, explicitIndices };
}

// --- Parse visual cue args ---

interface ParsedAction {
  anchor: number | "^";
  verb: string;
  args: Args;
}

// `parseCueArgs` lives in verb-registry.ts beside `Args`; re-exported for the callers that import it from here.
export { parseCueArgs };

// --- Pad parser ---

export function parsePad(raw: string | number | undefined): { padStart?: number; padEnd?: number } {
  if (raw === undefined) return {};
  const str = String(raw);
  if (str.includes(",")) {
    const [startStr, endStr] = str.split(",", 2);
    return { padStart: parseFloat(startStr) * 1000, padEnd: parseFloat(endStr) * 1000 };
  }
  const val = parseFloat(str) * 1000;
  return { padStart: val, padEnd: val };
}

// --- Convert parsed actions/directives to typed output ---

/** `dur=2.5` → 2500. Throws on a value that isn't a plain number of seconds. */
function durToMs(verb: string, raw: string): number {
  const secs = raw.trim() === "" ? NaN : Number(raw);
  if (Number.isNaN(secs)) throw new Error(`${verb} dur= needs seconds, got "${raw}"`);
  return secs * 1000;
}

/**
 * Stamp the timing arguments (`pad=`, `dur=`) a verb takes onto its action, per `VerbDef.timing`.
 * The one place timing lands on a cue action: verbs never read these keys themselves. A timing
 * argument the verb doesn't take is a warning, not a silent drop.
 */
function stampTiming(action: Action, verb: string, reg: VerbDef, args: Args): void {
  const rec = action as unknown as Record<string, unknown>;
  const takesPad = reg.timing !== "none";
  const takesDur = reg.timing === "pad+dur";

  if (args.pad !== undefined) {
    if (!takesPad) {
      console.warn(`  Warning: ${verb} takes no pad= (ignored)`);
    } else {
      const { padStart, padEnd } = parsePad(args.pad);
      if (padStart === undefined || Number.isNaN(padStart) || Number.isNaN(padEnd)) {
        throw new Error(`${verb} pad= needs seconds (or start,end), got "${args.pad}"`);
      }
      rec.padStart = padStart;
      rec.padEnd = padEnd;
    }
  } else if (takesPad && reg.defaultPadMs !== undefined) {
    rec.padStart = reg.defaultPadMs;
  }

  if (args.dur !== undefined) {
    if (!takesDur) {
      console.warn(`  Warning: ${verb} takes no dur= (ignored)`);
    } else {
      // dur=next: hold until the next shot or camera switch (planner), so pacing a take differently
      // never leaves the bare main video showing between shots
      if (args.dur.trim() === "next") rec.untilNext = true;
      else rec.dur = durToMs(verb, args.dur);
    }
  }
}

/**
 * `behind=person` (or `behind=person,mic`) on any cue: the thing it draws sits behind those mattes of the recording
 * under it (docs/layers.md). Undefined when absent; throws on a matte Studio cannot make.
 */
export function behindOf(verb: string, raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  // behind=none: in front, for a verb that goes behind by itself (collage)
  if (raw.trim() === "none") return [];
  const names = [...new Set(raw.split(",").map((s) => s.trim()))].filter(Boolean);
  const unknown = names.filter((n) => !MATTE_NAMES.includes(n));
  if (!names.length || unknown.length)
    throw new Error(
      `${verb} behind=${raw}: ${unknown.length ? `no matte "${unknown[0]}"` : "no matte named"} (${MATTE_NAMES.join(" | ")})`,
    );
  return names;
}

/** A cue's `sfx=`: auto, off, or a sound in the built-in library (sfx/library.json). */
function sfxSetting(value: string, verb: string): string {
  if (value === "auto" || value === "off" || isLibrarySound(value)) return value;
  throw new Error(`${verb} sfx=${value}: auto, off, or a library sound (${libraryNames().join(", ")}) (docs/sfx.md)`);
}

function toAction(parsed: ParsedAction): Action | null {
  if (parsed.verb === "pop") return null; // pop verb removed — skip silently

  const reg: VerbDef | undefined = VERB_REGISTRY[verbKey(parsed.verb)];
  if (!reg) {
    // Pass through unknown verbs into timeline.json — renderer ignores them
    console.warn(`  Warning: unknown verb "${parsed.verb}" (passed through to timeline)`);
    const target = parsed.args._target;
    const result: Record<string, unknown> = { anchor: parsed.anchor, verb: parsed.verb };
    if (target) result.text = target;
    for (const [k, v] of Object.entries(parsed.args)) {
      if (k !== "_target") result[k] = v;
    }
    return result as unknown as Action;
  }

  // `sfx=` (docs/sfx.md): any verb can carry it, like behind=; the verb's own parser never sees it
  const { sfx: sfxArg, ...args } = parsed.args;
  const action = reg.toAction(parsed.anchor, args);
  stampTiming(action, parsed.verb, reg, args);
  // a verb with its own behind= (photo-card's line numbers) reads it itself
  const behind = reg.ownBehind ? undefined : behindOf(parsed.verb, args.behind);
  const sfx = sfxArg !== undefined ? sfxSetting(sfxArg, parsed.verb) : undefined;
  // any verb can carry these: the planner copies an action's fields onto its entry's props, where evaluate() and
  // the sound cues (src/sfx/cues.ts) read them
  return behind || sfx
    ? ({ ...action, ...(behind ? { behind } : {}), ...(sfx ? { sfx } : {}) } as unknown as Action)
    : action;
}

function parseCamera(value: string): CameraDirective {
  const zoomMatch = /zoom=(\d+\.?\d*)/.exec(value);
  const originMatch = /origin=([^\s]+)/.exec(value);
  const sfxMatch = /(?:^|\s)sfx=(\S+)/.exec(value);
  const extras = {
    ...(zoomMatch ? { zoom: parseFloat(zoomMatch[1]) } : {}),
    ...(originMatch ? { origin: originMatch[1].replace(/,/g, " ") } : {}),
    ...(sfxMatch ? { sfx: sfxSetting(sfxMatch[1], "camera") } : {}),
  };

  // `camera push` is `camera slowZoom breathe=off`, 6% unless amount= says otherwise (docs/parallax.md)
  const push = /^push(\s|$)/.test(value);
  if (value.startsWith("slowZoom") || push) {
    const amountMatch = /amount=(\d+\.?\d*)/.exec(value);
    const breatheMatch = /breathe=(on|off)/.exec(value);
    const periodMatch = /period=(\d+\.?\d*)/.exec(value);
    const depth = parseDepthMove((k) => new RegExp(`(?:^|\\s)${k}=(\\S+)`).exec(value)?.[1]);
    return {
      preset: "slowZoom",
      ...(amountMatch ? { amount: parseFloat(amountMatch[1]) } : push ? { amount: PUSH_AMOUNT } : {}),
      ...(push ? { breathe: false } : breatheMatch ? { breathe: breatheMatch[1] === "on" } : {}),
      ...(periodMatch ? { period: parseFloat(periodMatch[1]) } : {}),
      ...(depth ? { depth } : {}),
      ...extras,
    };
  }
  return { preset: "static", ...extras };
}

function toDirectives(raw: Record<string, string>): Directives {
  const result: Directives = {};
  if (raw.camera) result.camera = parseCamera(raw.camera);
  if (raw.captions) result.captions = raw.captions as "on" | "off";
  if (raw.theme) {
    result.themeName = raw.theme;
  }
  if (raw.logo) result.logo = raw.logo;
  if (raw.active) result.active = raw.active;
  if (raw.switch) result.switch = raw.switch;
  const rawCaptionStyle = raw["caption-style"];
  if (rawCaptionStyle) {
    // the style, then its arguments (`tiktok y=72 font=64`); flatten parses them with the verb's own toAction
    const styleName = rawCaptionStyle.trim().split(/\s+/)[0];
    if (styleName === "tiktok" || styleName === "clean" || styleName === "subtitle") {
      result.captionStyle = rawCaptionStyle.trim();
    } else {
      console.warn(`  Warning: unknown caption-style "${styleName}", using default`);
    }
  }
  return result;
}

/** Strip pad=X from a directive value string, returning the cleaned value and pad in ms. */
function extractDirectivePad(value: string): { cleanValue: string; padMs?: number } {
  const match = /\bpad=([-\d.]+)/.exec(value);
  if (!match) return { cleanValue: value };
  return {
    cleanValue: value.replace(/\s*\bpad=[-\d.]+/, "").trim(),
    padMs: parseFloat(match[1]) * 1000,
  };
}

/** Build a videos map from AST declarations. Unnamed VIDEO gets key "default". */
function buildVideosMap(declarations: VideoDeclaration[]): Record<string, string> {
  const videos: Record<string, string> = {};
  for (const v of declarations) {
    const name = v.name ?? "default";
    videos[name] = v.src;
  }
  return videos;
}

// --- Word-to-transcript matching ---

interface MatchResult {
  tokens: Token[];
  anchors: Anchor[];
  anchorCount: number;
  nextTranscriptIdx: number;
}

function matchWordsToTranscript(
  extracted: ExtractedWord[],
  transcript: TranscriptCaption[],
  transcriptIdx: number,
  globalOffset: number,
  startingAnchorCount: number,
  explicitIndices?: ExplicitIndexMap,
): MatchResult {
  const tokens: Token[] = [];
  const anchors: Anchor[] = [];
  let anchorCount = startingAnchorCount;
  const groupEndMs = new Map<number, number>();
  const groupAnchorIdx = new Map<number, number>();
  const groupWords = new Map<number, string[]>();

  // Collect explicitly claimed indices so auto-numbering can skip them
  const claimedIndices = new Set<number>();
  if (explicitIndices) {
    for (const idx of explicitIndices.values()) {
      claimedIndices.add(idx);
    }
  }

  /** Get the next auto-assigned anchor index, skipping any claimed by explicit indices */
  function nextAutoIndex(): number {
    anchorCount++;
    while (claimedIndices.has(anchorCount)) {
      anchorCount++;
    }
    return anchorCount;
  }

  for (const word of extracted) {
    const wordNorm = normalizeWord(word.text);
    if (!wordNorm) continue;

    let matched = false;
    for (let ti = transcriptIdx; ti < transcript.length; ti++) {
      const cap = transcript[ti];
      const capNorm = normalizeWord(cap.text);
      if (!capNorm) continue;

      if (capNorm === wordNorm) {
        tokens.push({
          text: cap.text.trim(),
          displayText: word.displayText,
          startMs: cap.startMs + globalOffset,
          endMs: cap.endMs + globalOffset,
          ...(word.boldGroupId != null ? { emphasis: true } : {}),
          ...(word.codeGroupId != null ? { code: true } : {}),
          ...(word.keyword ? { keyword: true } : {}),
        });

        // Create one anchor per range group that this word is the first of
        for (const gid of word.anchorForGroupIds) {
          const explicitIdx = explicitIndices?.get(gid);
          const anchorIndex = explicitIdx ?? nextAutoIndex();
          const anchor: Anchor = {
            index: anchorIndex,
            word: word.text,
            startMs: cap.startMs + globalOffset,
          };
          anchors.push(anchor);
          groupAnchorIdx.set(gid, anchors.length - 1);
          groupEndMs.set(gid, cap.endMs + globalOffset);
          if (!groupWords.has(gid)) groupWords.set(gid, []);
          groupWords.get(gid)!.push(word.text);
        }

        // Rewrite anchors create one anchor
        if (word.isRewriteAnchor) {
          const anchorIndex = nextAutoIndex();
          const anchor: Anchor = {
            index: anchorIndex,
            word: word.text,
            startMs: cap.startMs + globalOffset,
            rewrite: true,
          };
          anchors.push(anchor);
        }

        // Track group membership for all words in range (anchor or not)
        for (const gid of [word.boldGroupId, word.italicGroupId, word.underlineGroupId, word.codeGroupId]) {
          if (gid != null && !word.anchorForGroupIds.includes(gid)) {
            groupEndMs.set(gid, cap.endMs + globalOffset);
            if (!groupWords.has(gid)) groupWords.set(gid, []);
            groupWords.get(gid)!.push(word.text);
          }
        }

        transcriptIdx = ti + 1;
        matched = true;
        break;
      }
    }

    if (!matched) {
      console.warn(`  Warning: could not match word "${word.text}" in transcript after position ${transcriptIdx}`);
    }
  }

  // Backfill endMs and word for multi-word range anchors
  for (const [groupId, endMs] of groupEndMs) {
    const idx = groupAnchorIdx.get(groupId);
    if (idx != null) {
      const anchor = anchors[idx];
      const words = groupWords.get(groupId);
      if (words && words.length > 1) {
        anchor.word = words.join(" ");
        anchor.endMs = endMs;
      }
    }
  }

  return { tokens, anchors, anchorCount, nextTranscriptIdx: transcriptIdx };
}

/** Build a masks map from VIDEO declarations that have mask= params. */
function buildMasksMap(declarations: VideoDeclaration[]): Record<string, string> {
  const masks: Record<string, string> = {};
  for (const v of declarations) {
    if (v.mask) {
      const name = v.name ?? "default";
      masks[name] = v.mask;
    }
  }
  return masks;
}

/** Check if a cue is persistent (directive behavior: state accumulates until overridden). */
function isPersistentCue(cue: CueNode): boolean {
  const key = verbKey(cue.verb);
  return VERB_REGISTRY[key]?.persistent === true;
}

// --- Main resolver ---

export function resolve(ast: ScriptAST, transcript: TranscriptCaption[]): CompilerTimeline {
  let nextGroupId = 0;
  let transcriptIdx = 0;
  const resolvedPhrases: Phrase[] = [];
  let globalOffset = 0;

  // Walk blocks, accumulating directives
  const currentDirectives: Record<string, string> = {};
  const currentDirectivePads: Record<string, number> = {};
  // Non-persistent standalone cues, pending attachment to the next phrase
  const pendingCues: CueNode[] = [];
  const deckNames = ast.videos.filter((v) => /\.md$/i.test(v.src)).map((v) => v.name ?? "default");

  for (const block of ast.blocks) {
    for (const item of block.items) {
      if (item.type === "cue") {
        if (REMOVED_DIRECTIVES.has(item.verb)) {
          throw new Error(
            `Directive "> ${item.verb}" has been removed. Use the "${item.verb === "panel" ? item.rawArgs : item.verb}" verb instead.`,
          );
        }
        if (item.verb === "offset") {
          globalOffset = parseInt(item.rawArgs, 10) || 0;
          continue;
        }
        // Normalize script-facing directive names to registry keys (e.g. caption-style → captionStyle)
        const key = verbKey(item.verb);
        const verbDef = VERB_REGISTRY[key];
        if (!verbDef) {
          throw new Error(`Unknown directive "> ${item.verb} ${item.rawArgs}"`);
        }
        if (!verbDef.persistent) {
          // Non-persistent verb: attach as a [^] cue on the next phrase
          pendingCues.push(item);
          continue;
        }
        {
          const { cleanValue, padMs } = extractDirectivePad(item.rawArgs);
          currentDirectives[item.verb] = cleanValue;
          if (padMs != null) {
            currentDirectivePads[item.verb] = padMs;
          } else {
            // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
            delete currentDirectivePads[item.verb];
          }
        }
        continue;
      }

      // item.type === "row"
      const row = item;
      const {
        words: extracted,
        nextGroupId: updatedGroupId,
        explicitIndices,
      } = extractWordsFromSegments(row.segments, nextGroupId);
      nextGroupId = updatedGroupId;

      // Separate row cues into persistent (directive-style) and non-persistent (action-style).
      // Persistent [^] cues update the directive state for the current phrase.
      const rowDirectives = { ...currentDirectives };
      const rowDirectivePads = { ...currentDirectivePads };
      const actionCues: CueNode[] = [];
      for (const cue of row.cues) {
        if (cue.anchor === "^" && isPersistentCue(cue)) {
          const { cleanValue, padMs } = extractDirectivePad(cue.rawArgs);
          rowDirectives[cue.verb] = cleanValue;
          if (padMs != null) {
            rowDirectivePads[cue.verb] = padMs;
          } else {
            // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
            delete rowDirectivePads[cue.verb];
          }
        } else {
          actionCues.push(cue);
        }
      }

      const match = matchWordsToTranscript(extracted, transcript, transcriptIdx, globalOffset, 0, explicitIndices);
      const { tokens, anchors } = match;
      transcriptIdx = match.nextTranscriptIdx;

      if (tokens.length === 0) continue;

      // Parse visual cue lines into actions
      const actions: Action[] = [];
      const allCues = [...pendingCues, ...actionCues];
      pendingCues.length = 0;
      // A `> slide <name>` on its own line opens a scene on the deck (src/deck/scene-defaults.ts): unless the deck
      // is already on screen or the paragraph says otherwise, it comes on here with the camera (the PiP's, else
      // the one on screen) in the slide's hole, as if `> [^]: active <deck> pip=<camera> pos=region:*` were written.
      const opener = allCues.find((c) => c.anchor === "^" && c.verb === "slide");
      if (opener && deckNames.length > 0) {
        const deck = parseCueArgs(opener.rawArgs).deck ?? (deckNames.length === 1 ? deckNames[0] : undefined);
        const showsDeck = (raw: string) => {
          const a = parseCueArgs(raw);
          return deckNames.includes(a._target ?? "") || deckNames.includes(a.pip ?? "");
        };
        const current = rowDirectives.active ?? "";
        const written = allCues.some((c) => c.verb === "active" && showsDeck(c.rawArgs));
        if (deck && !showsDeck(current) && !written) {
          const now = parseCueArgs(current);
          // a script that never wrote `> active` is on its first video
          const first = ast.videos.find((v) => !deckNames.includes(v.name ?? "default"));
          const camera = now.pip ?? now._target ?? first?.name;
          const rawArgs = camera ? `${deck} pip=${camera} pos=region:${now.pip ? "*" : "*?"}` : deck;
          allCues.unshift({ ...opener, verb: "active", rawArgs });
        }
      }
      for (const cue of allCues) {
        const args = parseCueArgs(cue.rawArgs);
        let verb = cue.verb;

        // Alias pre-processing (rewrites before registry lookup)
        const alias = applyVerbAlias(verb, args);
        let resolvedArgs = args;
        if (alias) {
          verb = alias.verb;
          resolvedArgs = alias.args;
          if (alias.directives) Object.assign(rowDirectives, alias.directives);
        }

        const a = toAction({ anchor: cue.anchor, verb, args: resolvedArgs });
        if (a) {
          actions.push(a);
        }

        // Persistent verbs update directive state for subsequent phrases.
        // Only update currentDirectives (inherited by next phrase), NOT rowDirectives
        // (this phrase's initial state). The cue already fires as an action at its
        // anchor time; the phrase-level directive should reflect the state at phrase start.
        const key = verbKey(verb);
        if (VERB_REGISTRY[key]?.persistent) {
          const rawValue = cue.rawArgs.replace(/\s*\bpad=[-\d.,]+/, "").trim();
          currentDirectives[cue.verb] = rawValue;
        }
      }

      // Stamp resolved anchor timing inline on actions (startMs, endMs).
      // This makes timing available directly on actions without chasing anchor indirection.
      // The anchor field is kept for the phrase pipeline; startMs/endMs are additive.
      for (const action of actions) {
        const rec = action as unknown as Record<string, unknown>;
        if (action.anchor === "^") {
          // Phrase-start anchor: resolve to first token's startMs
          rec.startMs = tokens[0].startMs;
          // LIST end markers get phrase endMs so the list persists through the phrase
          if (action.verb === "LIST" && (action as unknown as Record<string, unknown>).title === "end") {
            rec.endMs = tokens[tokens.length - 1].endMs;
          }
        } else {
          const anchor = anchors.find((a) => a.index === action.anchor);
          if (anchor) {
            rec.startMs = anchor.startMs;
            if (anchor.endMs != null) {
              rec.endMs = anchor.endMs;
            }
          }
        }
      }

      // Stamp badge actions onto anchor tokens
      for (let ai = actions.length - 1; ai >= 0; ai--) {
        const action = actions[ai];
        if (action.verb !== "badge") continue;
        const badgeSrc = (action as unknown as Record<string, unknown>).src as string;
        if (!badgeSrc) continue;
        if (action.anchor === "^") {
          if (tokens.length > 0) tokens[0].badge = badgeSrc;
        } else {
          const anchor = anchors.find((a) => a.index === action.anchor);
          if (anchor) {
            const token = tokens.find((t) => t.startMs === anchor.startMs);
            if (token) token.badge = badgeSrc;
          }
        }
        actions.splice(ai, 1);
      }

      const phraseDirectives = toDirectives(rowDirectives);

      // Build text field: skip punctuation-only words (matches old compiler behavior
      // where trailing punctuation after [rewrite] was consumed by the placeholder regex)
      const textWords = extracted.map((w) => w.text).filter((w) => /[a-zA-Z0-9]/.test(w));

      resolvedPhrases.push({
        text: textWords.join(" "),
        tokens,
        anchors,
        actions,
        directives: phraseDirectives,
        ...(Object.keys(rowDirectivePads).length > 0 ? { directivePads: { ...rowDirectivePads } } : {}),
        startMs: tokens[0].startMs,
        endMs: tokens[tokens.length - 1].endMs,
      });

      // Update currentDirectives with persistent row cues (they persist to next phrase)
      for (const cue of row.cues) {
        if (cue.anchor === "^" && isPersistentCue(cue)) {
          const { cleanValue, padMs } = extractDirectivePad(cue.rawArgs);
          currentDirectives[cue.verb] = cleanValue;
          if (padMs != null) {
            currentDirectivePads[cue.verb] = padMs;
          } else {
            // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
            delete currentDirectivePads[cue.verb];
          }
        }
      }
    }
  }

  const durationMs = transcript.length > 0 ? transcript[transcript.length - 1].endMs : 0;

  const rawMasks = buildMasksMap(ast.videos);
  return {
    videos: buildVideosMap(ast.videos),
    durationMs,
    phrases: resolvedPhrases,
    rawMasks: Object.keys(rawMasks).length > 0 ? rawMasks : undefined,
  };
}
