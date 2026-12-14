// Analysis pipeline: determines anchor usage without mutating timeline types.
//
// Single authority for "what's used/unused" that normalize transforms consume.
// Also detects redundant directives and combinable phrases — structural cleanup
// opportunities in the script.

import { parse } from "./compiler/parse";
import { resolve } from "./compiler/resolve";
import type { TranscriptCaption } from "./compiler/resolve";
import type { ScriptAST } from "./compiler/ast";
import type { CompilerTimeline } from "./types/timeline";
import { VERB_REGISTRY, verbKey } from "./verb-registry";

/** Map script-facing directive names to registry keys where they differ. */

interface AnchorAnalysis {
  index: number;
  type: "bold" | "rewrite" | "italic" | "underline";
  word: string;
  used: boolean;
  reasons: string[];
}

interface RedundantDirective {
  name: string;
  value: string;
  reason: "unchanged from previous phrase";
}

export interface PhraseAnalysis {
  phraseIdx: number;
  anchors: AnchorAnalysis[];
  redundantDirectives: RedundantDirective[];
}

export interface RedundantStandaloneDirective extends RedundantDirective {
  line: number;
}

export interface Analysis {
  ast: ScriptAST;
  timeline: CompilerTimeline;
  phrases: PhraseAnalysis[];
  redundantDirectives: RedundantStandaloneDirective[];
}

// --- Redundant directive detection ---

interface RedundantDirectiveResult {
  perPhrase: Map<number, RedundantDirective[]>;
  standalone: RedundantStandaloneDirective[];
}

/** Check if a verb is persistent (directive behavior). */
function isPersistentVerb(verb: string): boolean {
  const key = verbKey(verb);
  return VERB_REGISTRY[key]?.persistent === true;
}

function findRedundantDirectives(ast: ScriptAST): RedundantDirectiveResult {
  const perPhrase = new Map<number, RedundantDirective[]>();
  const standalone: RedundantStandaloneDirective[] = [];
  const effectiveDirectives: Record<string, string> = {};
  let phraseIdx = 0;

  for (const block of ast.blocks) {
    for (const item of block.items) {
      if (item.type === "cue") {
        // Standalone cue — check persistent ones for redundancy
        if (isPersistentVerb(item.verb)) {
          if (effectiveDirectives[item.verb] === item.rawArgs) {
            standalone.push({
              name: item.verb,
              value: item.rawArgs,
              reason: "unchanged from previous phrase",
              line: item.location.start.line,
            });
          }
          effectiveDirectives[item.verb] = item.rawArgs;
        }
        continue;
      }

      // Row — check persistent [^] cues for redundancy
      const row = item;
      const redundant: RedundantDirective[] = [];

      for (const cue of row.cues) {
        if (cue.anchor === "^" && isPersistentVerb(cue.verb)) {
          if (effectiveDirectives[cue.verb] === cue.rawArgs) {
            redundant.push({
              name: cue.verb,
              value: cue.rawArgs,
              reason: "unchanged from previous phrase",
            });
          }
        }
      }

      for (const cue of row.cues) {
        if (cue.anchor === "^" && isPersistentVerb(cue.verb)) {
          effectiveDirectives[cue.verb] = cue.rawArgs;
        }
      }

      perPhrase.set(phraseIdx, redundant);
      phraseIdx++;
    }
  }

  return { perPhrase, standalone };
}

// --- Main analysis ---

export function analyze(scriptText: string, transcript: TranscriptCaption[]): Analysis {
  const ast = parse(scriptText);
  const timeline = resolve(ast, transcript);

  // Anchor analysis
  const phrases: PhraseAnalysis[] = [];
  let phraseIdx = 0;

  // Redundant directives (computed per-phrase + standalone)
  const { perPhrase: redundantDirMap, standalone: redundantStandaloneDirs } = findRedundantDirectives(ast);

  for (const block of ast.blocks) {
    for (const item of block.items) {
      if (item.type !== "row") continue;

      const row = item;
      const phrase = timeline.phrases[phraseIdx];
      phraseIdx++;

      if (!phrase) continue;

      // Build anchor types from row.segments by pairing markers
      const anchorTypes: { type: "bold" | "rewrite" | "italic" | "underline"; word: string }[] = [];
      {
        let inBold = false,
          inItalic = false,
          inUnderline = false;
        let boldWords: string[] = [],
          italicWords: string[] = [],
          underlineWords: string[] = [];
        for (const seg of row.segments) {
          if (seg.type === "bold-marker") {
            if (!inBold) {
              boldWords = [];
              inBold = true;
            } else {
              anchorTypes.push({ type: "bold", word: boldWords.join(" ") });
              inBold = false;
            }
          } else if (seg.type === "italic-marker") {
            if (!inItalic) {
              italicWords = [];
              inItalic = true;
            } else {
              anchorTypes.push({ type: "italic", word: italicWords.join(" ") });
              inItalic = false;
            }
          } else if (seg.type === "underline-marker") {
            if (!inUnderline) {
              underlineWords = [];
              inUnderline = true;
            } else {
              anchorTypes.push({ type: "underline", word: underlineWords.join(" ") });
              inUnderline = false;
            }
          } else if (seg.type === "text") {
            const words = seg.value.split(/\s+/).filter((w: string) => w.length > 0);
            if (inBold) boldWords.push(...words);
            if (inItalic) italicWords.push(...words);
            if (inUnderline) underlineWords.push(...words);
          } else if (seg.type === "rewrite") {
            anchorTypes.push({ type: "rewrite", word: seg.spoken });
          }
        }
      }

      const redundantDirectives = redundantDirMap.get(phraseIdx - 1) ?? [];

      if (anchorTypes.length === 0) {
        phrases.push({ phraseIdx: phraseIdx - 1, anchors: [], redundantDirectives });
        continue;
      }

      // Collect referenced anchor indices from cues
      const referencedIndices = new Set(row.cues.map((c) => c.anchor));

      // Determine effective captions state
      const captionsDirective = phrase.directives.captions;
      const captionsOn = captionsDirective !== "off";

      // Analyze each anchor
      const anchorAnalyses: AnchorAnalysis[] = anchorTypes.map((at, i) => {
        const index = i + 1; // 1-based
        const reasons: string[] = [];
        let used = false;

        if (referencedIndices.has(index)) {
          used = true;
          reasons.push("referenced by cue");
        }

        // an italic phrase is a deck click (src/deck/scene-defaults.ts): its mark is what it does
        if (at.type === "italic") {
          used = true;
          reasons.push("deck click");
        }

        if (at.type === "rewrite" && captionsOn) {
          used = true;
          reasons.push("display effect (captions on)");
        }

        return { index, type: at.type, word: at.word, used, reasons };
      });

      phrases.push({ phraseIdx: phraseIdx - 1, anchors: anchorAnalyses, redundantDirectives });
    }
  }

  return { ast, timeline, phrases, redundantDirectives: redundantStandaloneDirs };
}
