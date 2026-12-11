/**
 * Verb grouping: list segments, list-section-intros, verb runs (definition/gauge),
 * sequences, and interval collection utilities.
 *
 * Steps 3–5 of the planning pipeline.
 */

import type { Token, ListStyle, ListLayout, ListSide, ListSize } from "../types/timeline";
import type { OverlayEntry, VideoSplitLayout } from "../types/composition";
import { VERB_REGISTRY, COMPONENT_TO_VERB } from "../verb-registry";
import { LIST, LIST_SECTION_INTRO, VERB_RUN } from "./policy";
import type { ResolvedAction, DirectiveIndex } from "./directives";
import { layoutEndAt, lookupDirective, windowEndAt } from "./directives";

// --- Interval utilities ---

/** Merge overlapping/adjacent intervals into a minimal set. */
export function mergeIntervals(intervals: { startMs: number; endMs: number }[]): { startMs: number; endMs: number }[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) => a.startMs - b.startMs);
  const merged: { startMs: number; endMs: number }[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    if (sorted[i].startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, sorted[i].endMs);
    } else {
      merged.push({ ...sorted[i] });
    }
  }
  return merged;
}

/** Collect time intervals from overlay entries whose verb occupies the given channel. */
export function collectChannelIntervals(
  channel: string,
  allEntries: OverlayEntry[],
): { startMs: number; endMs: number }[] {
  const intervals: { startMs: number; endMs: number }[] = [];

  for (const entry of allEntries) {
    const verb = COMPONENT_TO_VERB[entry.component] ?? entry.component;
    const reg = VERB_REGISTRY[verb];
    if (reg?.occupies?.includes(channel)) {
      if (channel === "text" && verb === "title" && entry.props?.pos === "top") continue;
      intervals.push({ startMs: entry.startMs, endMs: entry.endMs });
    }
  }

  return intervals;
}

// --- List grouping ---

/** Compute the video split layout for a list panel (how the video shrinks). */
function listPanelSplit(panelSide: string, panelSize: string): VideoSplitLayout | null {
  if (panelSide === "center") return null;
  if (panelSide === "top") {
    return { side: "bottom", heightFrac: 0.5 };
  }
  const videoSide = panelSide === "left" ? "right" : "left";
  // gradient panels overlap the video's edge, so the video keeps more of the frame
  const widthFrac = panelSize === "full" ? 0.4 : panelSize.startsWith("gradient") ? 0.66 : 0.5;
  // ...and its fade (ListPanelOverlay's GRADIENT_FADE_PERCENT) covers the video's inner 18%
  if (panelSize.startsWith("gradient")) return { side: videoSide, widthFrac, coveredFrac: 0.18 };
  return { side: videoSide, widthFrac };
}

interface ListPanel {
  title: string;
  items: { text: string; revealMs: number; icon?: string }[];
  listStyle: ListStyle;
  listLayout: ListLayout;
  panelSide: ListSide | undefined;
  panelSize: ListSize;
  panelStartMs: number;
  panelEndMs: number;
  startMs: number;
  active?: string;
}

/** All verbs that "own" subsequent list items — used as boundaries by both grouping functions. */
const LIST_OPENERS = new Set(["LIST", "list-section-intro"]);

/** Find the first speech token that starts at or after `afterMs`. */
function findNextSpeechBoundary(tokens: Token[], afterMs: number): number | null {
  for (const t of tokens) {
    if (t.startMs >= afterMs) return t.startMs;
  }
  return null;
}

export function groupListSegments(
  actions: ResolvedAction[],
  dirIndex: DirectiveIndex,
  tokens: Token[],
): OverlayEntry[] {
  const windows = dirIndex.windows;
  // Find LIST openers (excluding "end" markers) and their matching list items
  const listOpeners = actions.filter((a) => a.verb === "LIST" && a.title !== "end");
  const listEndMarkers = actions.filter((a) => a.verb === "LIST" && a.title === "end");
  const allOpeners = actions.filter((a) => LIST_OPENERS.has(a.verb) && a.title !== "end");
  const listItems = actions.filter((a) => a.verb === "list");

  // Build index maps to avoid O(n) indexOf calls in loops
  const actionIndexMap = new Map<ResolvedAction, number>();
  for (let i = 0; i < actions.length; i++) actionIndexMap.set(actions[i], i);

  const panels: ListPanel[] = [];

  for (const opener of listOpeners) {
    const title = opener.title ?? "List";
    const side = opener.side;
    const size = opener.size ?? "compact";
    const listStyle = (opener.style as ListStyle) ?? LIST.defaultStyle;
    const listLayout = opener.layout ?? LIST.defaultLayout;
    const active = opener.active;

    // Collect list items that belong to this opener
    // Items between this opener and the next opener of ANY type (LIST or list-section-intro)
    const openerIdx = actionIndexMap.get(opener)!;
    const openerPos = allOpeners.indexOf(opener);
    const nextOpenerIdx =
      openerPos + 1 < allOpeners.length ? actionIndexMap.get(allOpeners[openerPos + 1])! : actions.length;

    const items = listItems
      .filter((item) => {
        const itemIdx = actionIndexMap.get(item)!;
        return itemIdx > openerIdx && itemIdx < nextOpenerIdx;
      })
      .map((item) => ({
        text: item.text ?? "",
        revealMs: item.startMs,
        icon: item.icon,
      }));

    // Also include items at the same startMs as the opener (same anchor)
    const sameTimeItems = listItems
      .filter((item) => {
        const itemIdx = actionIndexMap.get(item)!;
        return itemIdx >= openerIdx && itemIdx < nextOpenerIdx && item.startMs >= opener.startMs;
      })
      .map((item) => ({
        text: item.text ?? "",
        revealMs: item.startMs,
        icon: item.icon,
      }));

    // Use sameTimeItems if we got more items that way, else use positional items
    const finalItems = sameTimeItems.length >= items.length ? sameTimeItems : items;

    // Compute panel lifetime
    // Check if opener has a range anchor (endMs > startMs means range anchor was present)
    let panelStartMs: number;
    let panelEndMs: number;

    // Check for explicit "LIST end" marker after this opener
    const endMarker = listEndMarkers.find((a) => a.startMs > opener.startMs);

    if (opener.endMs > opener.startMs) {
      // Anchor carried an endMs — use it as a floor, but extend to cover all items
      panelStartMs = opener.startMs;
      const lastItem = finalItems[finalItems.length - 1];
      const furthestItemMs = lastItem?.revealMs ?? opener.endMs;
      panelEndMs = Math.max(opener.endMs, furthestItemMs + LIST.minDwellMs);
    } else if (endMarker) {
      // Explicit end marker — use end of the marker's phrase (last token endMs)
      panelStartMs = Math.min(
        finalItems[0]?.revealMs != null ? finalItems[0].revealMs - LIST.leadMs : opener.startMs,
        opener.startMs,
      );
      panelEndMs = endMarker.endMs > endMarker.startMs ? endMarker.endMs : endMarker.startMs;
    } else {
      // Infer from item timing
      const firstItemMs = finalItems[0]?.revealMs;
      // Use last item's endMs if available (from range anchors), otherwise startMs
      const ownedItems = listItems.filter((item) => {
        const idx = actionIndexMap.get(item)!;
        return idx > openerIdx && idx < nextOpenerIdx;
      });
      const lastAction = ownedItems.length > 0 ? ownedItems[ownedItems.length - 1] : undefined;
      const lastItemEnd =
        lastAction?.endMs && lastAction.endMs > lastAction.startMs ? lastAction.endMs : lastAction?.startMs;

      const inferredStart = firstItemMs != null ? firstItemMs - LIST.leadMs : opener.startMs;
      // If opener has pad, its startMs may be earlier than inferred — use the earlier of the two
      panelStartMs = Math.min(inferredStart, opener.startMs);

      // Plan within the layout window — constraints are inputs, not post-hoc clamps
      const windowEnd = layoutEndAt(windows, panelStartMs);

      // Snap-to-speech: find the next spoken word after the content ends,
      // and set panelEndMs so the exit animation completes right as new speech starts.
      const contentEndMs = lastItemEnd ?? opener.startMs;
      const lastRevealMs = finalItems[finalItems.length - 1]?.revealMs ?? contentEndMs;
      const alreadyDwelled = contentEndMs - lastRevealMs;
      const remainingDwell = Math.max(0, LIST.minDwellMs - alreadyDwelled);

      const nextSpeech = findNextSpeechBoundary(tokens, contentEndMs + remainingDwell);
      if (nextSpeech != null && nextSpeech <= Math.min(contentEndMs + LIST.trailMs, windowEnd)) {
        // Snap to speech boundary, ensuring room for exit animation
        panelEndMs = Math.max(nextSpeech, contentEndMs + LIST.exitMs);
      } else {
        // No speech boundary within window — fixed trail, capped at window
        panelEndMs = Math.min(contentEndMs + LIST.trailMs, windowEnd);
      }
    }

    panels.push({
      title,
      items: finalItems,
      listStyle,
      listLayout,
      panelSide: side,
      panelSize: size,
      panelStartMs,
      panelEndMs,
      startMs: panelStartMs,
      active,
    });
  }

  return panels.map((panel) => {
    // Safety net — should be a no-op for inferred panels (window already constrains planning above)
    const endMs = Math.min(panel.panelEndMs, layoutEndAt(windows, panel.panelStartMs));
    // Apply side default at the last moment — upstream preserves undefined to signal "author didn't specify"
    const resolvedSide: ListSide = panel.panelSide ?? "left";
    const layoutClaim = listPanelSplit(resolvedSide, panel.panelSize);
    return {
      startMs: panel.panelStartMs,
      endMs,
      component: "list-panel",
      props: {
        title: panel.title,
        items: panel.items,
        listStyle: panel.listStyle,
        listLayout: panel.listLayout,
        panelSide: resolvedSide,
        panelSize: panel.panelSize,
        startMs: panel.startMs,
        durationMs: endMs - panel.panelStartMs,
        ...(panel.active ? { active: panel.active } : {}),
        // `> switch … blur=off` standing at the panel's start: its slide-in is not motion-blurred
        ...(lookupDirective(dirIndex, "switch", panel.panelStartMs)?.blur === false ? { blur: false } : {}),
      },
      ...(layoutClaim ? { layoutClaim } : {}),
    };
  });
}

// --- List section intros ---

export function groupListSectionIntros(actions: ResolvedAction[], dirIndex: DirectiveIndex): OverlayEntry[] {
  const windows = dirIndex.windows;
  const openers = actions.filter((a) => a.verb === "list-section-intro");
  const allOpeners = actions.filter((a) => LIST_OPENERS.has(a.verb));
  const listItems = actions.filter((a) => a.verb === "list");

  // Build index map to avoid O(n) indexOf calls
  const actionIndexMap = new Map<ResolvedAction, number>();
  for (let i = 0; i < actions.length; i++) actionIndexMap.set(actions[i], i);

  const entries: OverlayEntry[] = [];

  for (let oi = 0; oi < openers.length; oi++) {
    const opener = openers[oi];
    const openerIdx = actionIndexMap.get(opener)!;

    // Items between this opener and the next opener of ANY type (LIST or list-section-intro)
    const openerPos = allOpeners.indexOf(opener);
    const nextOpenerIdx =
      openerPos + 1 < allOpeners.length ? actionIndexMap.get(allOpeners[openerPos + 1])! : actions.length;

    const items = listItems
      .filter((item) => {
        const idx = actionIndexMap.get(item)!;
        return idx > openerIdx && idx < nextOpenerIdx;
      })
      .map((item) => ({
        text: item.text ?? "",
        reveal: item.reveal ?? false,
      }));

    // Duration: range anchor if available, else default — capped at layout window
    const windowEnd = windowEndAt(windows, opener.startMs);
    const rawDuration = opener.endMs > opener.startMs ? opener.endMs - opener.startMs : LIST_SECTION_INTRO.durationMs;
    const durationMs = Math.min(rawDuration, windowEnd - opener.startMs);

    // Alternate variant across openers
    const variant = oi % 2;

    const endMs = opener.startMs + durationMs;

    entries.push({
      startMs: opener.startMs,
      endMs,
      component: "list-section-intro",
      props: {
        title: opener.title ?? "",
        items,
        variant,
        durationMs,
      },
    });
  }

  return entries;
}

// --- Verb runs (definition, gauge) ---

interface VerbRunGroup {
  verb: string;
  actions: ResolvedAction[];
  startMs: number;
  endMs: number;
}

export function groupVerbRuns(
  actions: ResolvedAction[],
  dirIndex: DirectiveIndex,
  tokens: Token[],
): { definition: OverlayEntry[]; gauge: OverlayEntry[] } {
  const windows = dirIndex.windows;
  const definition: OverlayEntry[] = [];
  const gauge: OverlayEntry[] = [];

  const RUN_VERBS = ["definition", "gauge"];

  for (const verb of RUN_VERBS) {
    const verbActions = actions.filter((a) => a.verb === verb).sort((a, b) => a.startMs - b.startMs);

    const runs: VerbRunGroup[] = [];
    for (const action of verbActions) {
      // Compute this action's run extent
      let runEndMs: number;
      if (action.endMs > action.startMs) {
        // Range anchor provided endMs
        runEndMs = action.endMs;
      } else {
        runEndMs = action.startMs + VERB_RUN.defaultDurationMs;
      }

      const last = runs[runs.length - 1];
      if (last && last.endMs >= action.startMs) {
        // Extend existing run
        last.actions.push(action);
        last.endMs = runEndMs;
      } else {
        runs.push({ verb, actions: [action], startMs: action.startMs, endMs: runEndMs });
      }
    }

    for (const run of runs) {
      if (verb === "definition") {
        const firstAction = run.actions[0];
        const heading = firstAction.heading;
        const source = firstAction.source;

        // Build segments: each action in the run is a segment
        // For each action, find tokens within its time range for visibleTokens
        const segments = run.actions.map((a, actionIdx) => {
          // Use the action's startMs to find next action or run end for segment boundary
          const nextAction = run.actions[actionIdx + 1];
          const segEndMs = nextAction ? nextAction.startMs : run.endMs;

          // text="…" on the action: synthesize tokens from it (revealed at a reading pace) instead
          // of showing whatever happens to be spoken under the card.
          const segTokens = a.text
            ? (a.text
                .split(/\s+/)
                .filter(Boolean)
                .map((word, wi) => ({
                  text: word,
                  startMs: a.startMs + wi * 90,
                  endMs: a.startMs + wi * 90 + 90,
                })) as typeof tokens)
            : tokens.filter((t) => {
                const display = t.displayText ?? t.text;
                return display.length > 0 && t.startMs >= a.startMs && t.endMs <= segEndMs;
              });

          return {
            startMs: a.startMs,
            endMs: segEndMs,
            visibleTokens: segTokens,
          };
        });

        const windowEnd = windowEndAt(windows, run.startMs);
        const defEndMs = Math.min(run.endMs, windowEnd);
        definition.push({
          startMs: run.startMs,
          endMs: defEndMs,
          component: "definition-run",
          props: {
            heading,
            source,
            segments,
            runStartMs: run.startMs,
          },
        });
      } else if (verb === "gauge") {
        const segments = run.actions.map((a, actionIdx) => {
          const nextAction = run.actions[actionIdx + 1];
          const segEndMs = nextAction ? nextAction.startMs : run.endMs;
          return { startMs: a.startMs, endMs: segEndMs };
        });

        const windowEnd = windowEndAt(windows, run.startMs);
        const gaugeEndMs = Math.min(run.endMs, windowEnd);
        gauge.push({
          startMs: run.startMs,
          endMs: gaugeEndMs,
          component: "gauge-run",
          props: {
            segments,
            runStartMs: run.startMs,
          },
          layoutClaim: { side: "right", widthFrac: 0.42 },
        });
      }
    }
  }

  return { definition, gauge };
}

// --- Sequences ---

interface SequenceRun {
  items: { text: string; revealMs: number }[];
  startMs: number;
  endMs: number;
}

export function groupSequences(actions: ResolvedAction[], dirIndex: DirectiveIndex): OverlayEntry[] {
  const windows = dirIndex.windows;
  const runs: SequenceRun[] = [];

  const seqActions = actions.filter((a) => a.verb === "sequence").sort((a, b) => a.startMs - b.startMs);

  for (const action of seqActions) {
    const lastRun = runs[runs.length - 1];
    // Merge sequences within 2s — they span multiple phrases of narration
    if (lastRun && action.startMs <= lastRun.endMs + 2000) {
      lastRun.items.push({ text: action.text ?? "", revealMs: action.startMs });
      lastRun.endMs = Math.max(lastRun.endMs, action.endMs || action.startMs + 3000);
    } else {
      runs.push({
        items: [{ text: action.text ?? "", revealMs: action.startMs }],
        startMs: action.startMs,
        endMs: action.endMs || action.startMs + 3000,
      });
    }
  }

  return runs.map((run) => {
    const windowEnd = windowEndAt(windows, run.startMs);
    const endMs = Math.min(run.endMs, windowEnd);
    return {
      startMs: run.startMs,
      endMs,
      component: "sequence",
      props: {
        items: run.items,
        startMs: run.startMs,
        durationMs: endMs - run.startMs,
      },
    };
  });
}
