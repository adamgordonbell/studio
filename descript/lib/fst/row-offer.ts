/**
 * row-offer.ts — what one Problems row lets you do.
 *
 * The panel draws a button per action, in this order, and the keys read the same description, so a
 * key and a button can't disagree:
 *
 *   f       the row's main action, its first button; on a sliver whose plan is to keep it, dismiss
 *   m       its silence, where it has one (a filler)
 *   x or i  dismiss: ignore the finding, on every rule
 *
 * A row where you choose which speaker gives way (crosstalk, a continuer, a tight seam), or between two
 * different edge moves at one cut, has no main action in the panel: that choice is heard, not defaulted. What the command line does instead, and
 * every other difference between the two, is row-policy.ts, passed in by the caller.
 *
 * Pure, and imported by the browser client.
 */

import { movesIn, type MuteSpan, type SpreadOffer } from "../offer.js";
import { movesCompete, movesOf, reasons } from "./cut-rows.js";
import type { RuleName } from "../lint/rule-names.js";
import type { FindingRow, LintRow } from "./routes.js";
import type { CutFix, RowPolicy } from "./row-policy.js";

/** An action by itself: what row-command.ts turns into a write. */
export type RowActionSpec =
  | { kind: "mute"; mute: MuteSpan }
  | { kind: "spread"; spread: SpreadOffer }
  | {
      kind:
        | "close-seam"
        | "spread-out"
        | "move-edge"
        | "merge"
        | "absorb"
        | "remove-sliver"
        | "trim-silence"
        | "remove-filler"
        | "silence-filler";
    };

export type RowAction = {
  /** the button */
  label: string;
  /** its hover */
  title: string;
  /** the finding it is of, where the row stands for several (cut-rows.ts) and this is not the first */
  of?: FindingRow;
} & RowActionSpec;

export interface RowOffer {
  /** the row's edits, best first */
  actions: RowAction[];
  /** what `f` does: the first action, `dismiss` on a finding judged harmless, or null when the row is a
   *  choice between speakers */
  main: RowAction | { kind: "dismiss"; label: string } | null;
  /** what `x` and `i` do; null when the row can't be dismissed (no span to know it by again, already
   *  resolved, or a question) */
  dismiss: "ignore" | "unignore" | null;
}

const secs = (n: number): string => n.toFixed(2) + "s";
const ms = (s: number): string => (s * 1000).toFixed(0) + "ms";

/** Silence one speaker, at a cut or over an overlap. */
const mutes = (i: FindingRow, title: (m: MuteSpan) => string): RowAction[] =>
  (i.mutes ?? []).map((mute) => ({ kind: "mute", mute, label: "Redact " + mute.speaker, title: title(mute) }));

/** Part two speakers, one button per direction; ★ is the way the turn went, what the batch applies. */
const spreads = (i: FindingRow): RowAction[] =>
  (i.spreads ?? []).map((s) => {
    const turnWay = i.turnFirst === s.first;
    return {
      kind: "spread",
      spread: s,
      label: `${turnWay ? "★ " : ""}${s.first} ⇄ ${s.second} +${s.d.toFixed(1)}s`,
      title:
        (turnWay ? `turn direction (${i.turnSub ?? i.turn}) — ` : "") +
        `de-overlap: ${s.first} keeps their timing; ${s.second}'s phrase moves after it (${secs(s.d)} inserted on both tracks — both sides stay audible and the overlapped words come back into the transcript)`,
    };
  });

function cutSound(i: FindingRow): RowAction[] {
  const out: RowAction[] = [];
  // The two clips become contiguous, so there is no cut left to sound bad. The rule offers it only
  // across a seam under CLOSE_SEAM_MAX_S, so it never replays a stretch of removed speech.
  if (i.seamGap != null && i.tauId && i.seamEdge && i.seamFrom != null && i.seamTo != null)
    out.push({
      kind: "close-seam",
      label: `Close seam (${ms(i.seamGap)}${i.seamWords ? `, + “${i.seamWords}”` : ""})`,
      title: `extend this clip's ${i.seamEdge} out to meet the next clip — they become contiguous and the cut is gone${i.seamWords ? `; the removed “${i.seamWords}” is heard again` : ""}; undoable from History`,
    });
  // Their sound can be silenced on their own track; the rule offers it when no spread fits.
  if (i.redact)
    out.push(
      ...mutes(
        i,
        (m) =>
          `silence ${m.speaker} over their sound at this cut (${secs(m.s1 - m.s0)}, on their own track) — the clip's speaker keeps playing`,
      ),
    );
  if (i.spreadOut && i.tauId && i.cutEdge) {
    const s = i.spreadOut;
    out.push({
      kind: "spread-out",
      label: `⇄ Spread ${s.first} first (+${s.d.toFixed(1)}s)`,
      title:
        `move ${s.second}'s phrase ${secs(s.d)} later in the sequence so ${s.first}'s sound ends first and is out of this cut` +
        (i.cutEdge === "start" ? `, then move this clip's start onto ${s.second}'s word` : "") +
        " — nothing is silenced; undoable from History",
    });
  }
  return out;
}

function sliver(i: FindingRow): RowAction[] {
  // By clip id: the edit finds where that clip is now. A row without one can't be acted on safely.
  if (!i.tauId) return [];
  const out: RowAction[] = [];
  // First when it is offered: the length and the pause stay, and two seams become one.
  if (i.absorb) {
    const side = i.absorb.side === "prev" ? "previous" : "next";
    out.push({
      kind: "absorb",
      label: `Absorb into ${side} clip`,
      title: `dissolve this residue and grow the ${side} clip by ${ms(i.absorb.gainS)} into its own silence — same comp length, one seam instead of two, and the pause becomes continuous room tone; undoable from History`,
    });
  }
  const len = i.durationS ?? (i.compTime != null && i.compTimeEnd != null ? i.compTimeEnd - i.compTime : 0);
  out.push({
    kind: "remove-sliver",
    label: `Remove ${ms(len)} clip`,
    title: "delete this clip — the composition shortens by its length and no spacer is left; undoable from History",
  });
  return out;
}

function silence(i: FindingRow): RowAction[] {
  if (i.srcStart == null || i.srcEnd == null) return [];
  return [
    {
      kind: "trim-silence",
      label: `Trim −${i.savedS != null ? i.savedS.toFixed(2) : "?"}s`,
      title: `shorten this gap as the silence op would (${i.silenceKind || "cut"}); undoable from History. Ignore instead to keep the beat — the batch and the CLI op both honour it`,
    },
  ];
}

function filler(i: FindingRow, policy: RowPolicy): RowAction[] {
  // An embedded filler clicks when cut: its one action is the mute, where there is quiet to make it between.
  // A silence needs the track-clock span.
  const near = i.category === "near", cuts = near || i.category === "free";
  if (
    !(cuts || i.quiet) ||
    i.spanClock !== "track" ||
    !i.speaker
  )
    return [];
  const word = `“${i.text || "filler"}”`;
  const out: RowAction[] = [];
  // Someone talking over it: a cut would take their words too.
  if (cuts && (!i.otherTalking || policy.fillerUnderSpeech === "cut"))
    out.push({
      kind: "remove-filler",
      label: `Remove ${word}${near ? " (near)" : ""}`,
      title: near
        ? "seam is NOT floor-clean — listen first, then trim if it sounds fine"
        : "trim this free-standing filler out of the clip (the composition shortens by the filler + its tail)",
    });
  out.push({
    kind: "silence-filler",
    label: `Silence ${word}`,
    title: `silence just the word on ${i.speaker}'s track — the pause stays (comp length unchanged)${i.quiet && i.noQuiet ? ". The next word follows at once: it ends at the dip before it" : i.noQuiet ? `. No quiet ${i.noQuiet === "both sides" ? "on either side" : i.noQuiet + " it"}: listen for a clipped edge` : i.shortQuiet ? `. Short quiet ${i.shortQuiet === "both sides" ? "on both sides" : i.shortQuiet + " it"}: listen to it first` : ""}`,
  });
  return out;
}

const overlap = (i: FindingRow): RowAction[] => [
  ...mutes(
    i,
    (m) => `silence ${m.speaker} over this overlap (extended to their word boundaries) — the other side keeps playing`,
  ),
  ...spreads(i),
];

const split = (i: FindingRow): RowAction[] =>
  i.headTauId
    ? [
        {
          kind: "merge",
          label: "Merge into 1",
          title:
            "collapse this run of clips into a single tau — same audio, same length, byte-identical playback; undoable from History",
        },
      ]
    : [];

/** The edits each rule's rows offer; a rule not here offers none of its own. */
const EDITS: Partial<Record<RuleName, (i: FindingRow, policy: RowPolicy) => RowAction[]>> = {
  "tau-cut-sound": cutSound,
  "tau-crosstalk": overlap,
  "tau-tight-seam": spreads,
  "tau-contiguous-split": split,
  "tau-suspect-sliver": sliver,
  "tau-silence": silence,
  "tau-filler": filler,
};

/** Rules whose row is a choice of which speaker gives way. */
const CHOICE: ReadonlySet<RuleName> = new Set<RuleName>(["tau-crosstalk", "tau-tight-seam"]);

/** Any rule may have worked out where a clip's edge should be. */
function moveEdge(i: FindingRow): RowAction[] {
  const m = i.moveEdge;
  if (!m) return [];
  const inward = movesIn(m);
  return [
    {
      kind: "move-edge",
      label: `⇥ Move ${m.edge} (${inward ? "−" : "+"}${secs(m.by)})`,
      title: `move the clip's ${m.edge} ${m.why} — ${secs(m.by)} ${inward ? "of sound no longer plays" : "more of the removed audio plays"}; undoable from History`,
    },
  ];
}

/** The spread a surface that picks for you applies, or null when the row's shape doesn't settle it:
 *  the smaller move at a tight seam; the way the turn went on crosstalk that covers a word of both. */
export function defaultSpread(r: { rule: string; category?: string; runWords?: number; mutes?: readonly unknown[]; spreads?: readonly SpreadOffer[]; turnFirst?: string }): SpreadOffer | null {
  const offers = r.spreads ?? [];
  if (r.rule === "tau-tight-seam") return [...offers].sort((a, b) => a.d - b.d)[0] ?? null;
  if (r.rule !== "tau-crosstalk" || r.category === "continuer" || r.mutes?.length !== 2 || r.runWords === 0) return null;
  return offers.find((o) => r.turnFirst && o.first === r.turnFirst) ?? null;
}

/** Best first, for a cut with several fixes (row-policy.ts); every other rule keeps its own order. */
const ordered = (rule: string, actions: RowAction[], policy: RowPolicy): RowAction[] =>
  rule === "tau-cut-sound" ? policy.cutFixOrder.flatMap((k) => actions.filter((a): a is RowAction & { kind: CutFix } => a.kind === k)) : actions;

/** What the row's findings offer, each finding's own; the same edit offered by two is there once. */
function offersOf(i: FindingRow, policy: RowPolicy): RowAction[] {
  const moves = new Set(movesOf(i).map((m) => m.of));
  const each = reasons(i).map((r): RowAction[] => {
    const own = [...(EDITS[r.rule]?.(r, policy) ?? []), ...(moves.has(r) ? moveEdge(r) : [])];
    return ordered(r.rule, own, policy).map((a) => (r === i ? a : { ...a, of: r }));
  });
  if (each.length === 1) return each[0];
  // the two edges of one cut each offer to close it: from either side it is the same seam
  const all = each.flat().filter((a, k, list) => a.kind !== "close-seam" || list.findIndex((b) => b.kind === "close-seam") === k);
  const rank = (a: RowAction): number => (policy.cutFixOrder.indexOf(a.kind as CutFix) + 1 || policy.cutFixOrder.length + 1);
  return all.sort((a, b) => rank(a) - rank(b));
}

/** `editable`: the document may be written and the row's clip is one this editor edits. */
export function rowOffer(i: LintRow, editable: boolean, policy: RowPolicy): RowOffer {
  if (i.mark) return { actions: [], main: null, dismiss: null };
  const actions = editable && !i.ignored && !i.resolved ? offersOf(i, policy) : [];
  const choice = reasons(i).some((r) => CHOICE.has(r.rule)) || actions.filter((a) => a.kind === "mute").length > 1 || (actions[0]?.kind === "move-edge" && movesCompete(i));
  const dismiss = reasons(i).some((r) => r.srcStart == null || r.srcEnd == null) || i.resolved ? null : i.ignored ? "unignore" : "ignore";
  if (policy.keptSliver === "dismiss" && i.rule === "tau-suspect-sliver" && i.sliverAction === "keep" && dismiss === "ignore")
    return { actions, main: { kind: "dismiss", label: "Ignore: harmless silence" }, dismiss };
  return {
    actions,
    main: !choice ? (actions[0] ?? null) : policy.speakerChoice === "ask" ? null : picked(i, actions),
    dismiss,
  };
}

/** The action a surface that picks for you takes on a choice between speakers. */
function picked(i: FindingRow, actions: RowAction[]): RowAction | null {
  if (!CHOICE.has(i.rule)) return actions[0] ?? null;
  const s = defaultSpread(i);
  return actions.find((a) => a.kind === "spread" && a.spread === s) ?? null;
}
