/**
 * Caption page planning: groups tokens into display pages using TikTok-style
 * pagination. Pure data transformation — no React dependencies.
 */

import { createTikTokStyleCaptions } from "@remotion/captions";
import type { Token, CaptionPage } from "../types/timeline";
import { CAPTIONS } from "./policy";

export function planCaptionPages(tokens: Token[], phraseBreakMs?: number[], combineMs?: number): CaptionPage[] {
  // Split tokens into per-phrase groups so captions never span phrase boundaries.
  const groups: Token[][] = [];
  if (phraseBreakMs && phraseBreakMs.length > 0) {
    let breakIdx = 0;
    let current: Token[] = [];
    for (const t of tokens) {
      // Advance past any phrase breaks this token is beyond
      while (breakIdx < phraseBreakMs.length && t.startMs >= phraseBreakMs[breakIdx]) {
        if (current.length > 0) groups.push(current);
        current = [];
        breakIdx++;
      }
      current.push(t);
    }
    if (current.length > 0) groups.push(current);
  } else {
    groups.push(tokens);
  }

  // Paginate each phrase group independently
  const allPages: CaptionPage[] = [];
  for (const group of groups) {
    allPages.push(...paginateGroup(group, combineMs));
  }
  return allPages;
}

function paginateGroup(tokens: Token[], combineMs: number = CAPTIONS.combineMs): CaptionPage[] {
  // Include all tokens (even hidden rewrites) so timing gaps are preserved
  // in the pagination. Hidden tokens get empty text but keep their time slots,
  // preventing distant visible words from merging into one page.
  const captions = tokens.map((t, i) => {
    const display = t.displayText ?? t.text;
    const text = display === "" ? "" : i === 0 ? display : ` ${display}`;
    return {
      text,
      startMs: t.startMs,
      endMs: t.endMs,
      timestampMs: null,
      confidence: null,
    };
  });

  const { pages: tikTokPages } = createTikTokStyleCaptions({
    captions,
    combineTokensWithinMilliseconds: combineMs,
  });

  return tikTokPages.map((page) => {
    const pageTokens = tokens.filter((t) => t.startMs >= page.startMs && t.startMs < page.startMs + page.durationMs);
    if (pageTokens.length === 0) {
      const closest = tokens.find((t) => t.startMs >= page.startMs);
      if (closest) pageTokens.push(closest);
    }
    const longestWordText = pageTokens.reduce((best, t) => {
      const display = t.displayText ?? t.text;
      return display.length > best.length ? display : best;
    }, "");

    return {
      tokens: pageTokens,
      text: page.text,
      startMs: pageTokens[0]?.startMs ?? page.startMs,
      endMs: pageTokens[pageTokens.length - 1]?.endMs ?? page.startMs + page.durationMs,
      longestWordText,
    };
  });
}
