/**
 * Rule: track-sync (pure tau math, no audio)
 *
 * INVARIANT: the tracks of a combined sequence are CO-TIMED. At any sequence
 * instant both tracks map to the same real moment, so a pair's relative
 * seq→source offset — REL(t) = srcA(t) − srcB(t) — is ~0 the whole way through.
 *
 * When that breaks (the original incident: a stale desktop-app edit branch,
 * forked ~20 commits back, got server-merged — `merge` + `merge_dangling_head`
 * commits — moving one track's scene and stepping the relative offset up to ~24s),
 * every downstream surface silently reads the wrong track material: the crosstalk
 * lint compares speakers at different moments, the mix plays them apart, labels
 * land on the wrong words. Nothing caught it. This does.
 *
 * Cheap by construction — the offset comes from each track's scene clock
 * (sceneClocks / trackSlots, the same tau math playback uses), NO audio decode —
 * so it runs in every lint pass and at fst-serve load. ERROR severity:
 * a sustained >0.25s relative offset is a deterministic defect, not a
 * listen-first suspicion. Never auto-fixed — the repair is upstream (re-sync in
 * Descript).
 *
 * WHAT SEPARATES A DESYNC FROM AN EDIT: TIME, NOT TAU SHAPE
 * ---------------------------------------------------------
 * Editing de-times the tracks on purpose all the time. An FST spread injects the
 * same spacer into both track scenes at slightly different sequence points, so
 * between those two points one track leads by the injected duration — and then the
 * second spacer closes it again. Equal lengths added to both tracks must not be
 * flagged. The question is only: HOW LONG is it acceptable to be out of whack?
 *
 * `RESYNC_WINDOW` is that answer. A stretch above tolerance is reported only if the
 * pair fails to come back into sync within it. That is the whole discriminator, and
 * it does not care what kind of tau caused the offset — which is exactly the point.
 *
 * An earlier version instead tried to recognise the spread structurally, adding each
 * track's cumulative gain-0 spacer length back to its source time. It could not
 * work, because two physically different objects share the shape "spacer with no
 * mediaRefId": an INSERT (source continuous across it — what a spread makes) and a
 * REDACT / silence-in-place (source jumps by the spacer's own length, so it is
 * already length-preserving). Adding a redact's length back is a pure phantom: on
 * one episode it put a permanent ~0.2s error on every reported number and invented a
 * wholly false 8:05–19:03 span. Nor would classifying by source continuity have
 * rescued it — on a real episode an unpaired INSERT is part of the genuine drift, so
 * "insert ⇒ add back" masks real displacement, and three spacers there are neither
 * kind (the source jumps by something other than 0 or the spacer's length).
 *
 * There is nothing to add back in any case: `trackSlots` emits a gap for every tau
 * without a `mediaRefId` whatever its gain, so a spacer is a HOLE in both directions
 * and `seqToTrack` returns null inside one. The raw REL sampled here IS the true
 * physical displacement.
 */

import { atSeq } from "../finding-time.js";
import type { SeqRefId, TrackName } from "../../id-types.js";
import { defineRule, type Issue } from "../types.js";
import type { TrackSeg } from "../../coordinate-clock.js";
import { outEnd } from "../../coordinate-clock.js";
import { seqToTrack, trackNamesByRef } from "../../audio/track-clock.js";
import { asSeq, type SeqT } from "../../clock-types.js";

const REL_TOL = 0.25; // s — co-timed tolerance; above this the pair is out of sync
const STEP = 0.2; // s — sync-scan granularity (pure arithmetic, so cheap even at 0.2s)

/**
 * How long the pair may be out of sync before it counts as a defect — the one number
 * to retune. A stretch above REL_TOL is reported only if it neither re-syncs nor ends
 * within this long; symmetrically, a span stays open until the pair has been back in
 * sync for this long, so a brief dip under tolerance doesn't chop one desync into
 * fragments.
 *
 * IT IS NOT A DELICATE THRESHOLD. On a real episode the seven spread pairs are out of sync for
 * at most 2.2s, and the genuine drift persists for 29 to 60 MINUTES. Anything from
 * ~5s to ~120s separates them identically — three orders of magnitude of margin.
 * That is precisely why this beats a structural predicate, which has to be right
 * about tau shapes and on a real episode was not.
 *
 * If wall-clock ever proves too blunt, the more principled version is to key the
 * tolerated region on CONTENT rather than seconds — whether any overlapping speech or
 * a phrase boundary falls inside the out-of-sync stretch, since that is what actually
 * makes a desync audible. Not built; 60s has three orders of magnitude of room.
 */
const RESYNC_WINDOW = 60; // s

export interface SyncSpan {
  s0: SeqT;
  s1: SeqT;
  /** seconds actually sampled out of tolerance inside [s0, s1] — the span's length
   *  counts the in-sync stretches between blips, this does not. */
  outDur: number;
  maxRel: number; // signed REL at the worst point
  offA: number; // track A's seq→src offset at the worst point
  offB: number; // track B's seq→src offset at the worst point
}

/**
 * Sample REL(t) = srcA(t) − srcB(t) where both tracks play, and return the stretches
 * that stay out of sync longer than RESYNC_WINDOW.
 *
 * A hole (either track playing nothing — a spacer, a cut) is neutral: REL is unknown
 * there, so it neither opens, extends, nor closes a span. Pure — the rule feeds it two
 * scene clocks, and a test or `scripts/track-sync-check.ts` can feed hand-built segs.
 */
export function syncSpans(a: TrackSeg[], b: TrackSeg[]): SyncSpan[] {
  const end = Math.max(a.length ? outEnd(a[a.length - 1]) : 0, b.length ? outEnd(b[b.length - 1]) : 0);
  const spans: SyncSpan[] = [];
  let cur: SyncSpan | null = null;
  let syncedSince: number | null = null; // first sampled instant back under tolerance

  // Report on time SPENT out of sync, not the span's extent. The hysteresis below keeps
  // a span open until the pair has been back in sync for RESYNC_WINDOW, so that a real
  // drift with a brief dip reads as one span — but it also chains separate blips that
  // sit less than RESYNC_WINDOW apart. Three spreads 32–56s apart (one draft, three
  // 1s blips) chained into one 78s "desync" judged on s1 − s0. Each spread is out of
  // sync for ~1s; a genuine drift is out for minutes — outDur separates them with the
  // same three orders of magnitude the extent was meant to.
  const close = () => {
    if (cur && cur.outDur >= RESYNC_WINDOW) spans.push(cur); // came back in time → an edit, not drift
    cur = null;
    syncedSince = null;
  };

  for (let t = 0; t <= end + 1e-9; t += STEP) {
    const sa = seqToTrack(a, asSeq(t));
    const sb = seqToTrack(b, asSeq(t));
    if (sa == null || sb == null) continue; // hole: REL unknown here
    const oa = sa - t;
    const ob = sb - t;
    const rel = oa - ob;
    if (Math.abs(rel) > REL_TOL) {
      syncedSince = null;
      if (!cur) cur = { s0: asSeq(t), s1: asSeq(t), outDur: 0, maxRel: rel, offA: oa, offB: ob };
      cur.s1 = asSeq(t);
      cur.outDur += STEP;
      if (Math.abs(rel) > Math.abs(cur.maxRel)) {
        cur.maxRel = rel;
        cur.offA = oa;
        cur.offB = ob;
      }
    } else if (cur) {
      if (syncedSince == null) syncedSince = t;
      else if (t - syncedSince >= RESYNC_WINDOW) close();
    }
  }
  close();
  return spans;
}

const sgn = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(2)}s`;

export interface TrackSyncPayload {
  trackA: string;
  trackB: string;
  seqStart: SeqT;
  seqEnd: SeqT;
  relOffset: number;
  offsetA: number;
  offsetB: number;
}

export const trackSyncRule = defineRule({
  name: "track-sync",
  description:
    "Tracks of a combined sequence must stay co-timed. Flags each stretch where a pair's relative seq→source offset exceeds 0.25s for 60s or more in total (brief blips from spreads, even several within a minute of each other, stay silent) — a desync (e.g. a stale app branch server-merged over the sequence). Pure tau math, no audio; ERROR.",
  docReads: "sequences", // reads no composition (lint/reuse.ts)

  needs: ["project", "clocks"],
  check({ project, clocks }) {
    const issues: Issue<"track-sync">[] = [];
    const played = [...clocks];
    // Only tracks of ONE sequence must be co-timed: each sequence has its own clock, so a
    // pair from two sequences (e.g. "host" in the interview vs "host narration" in the
    // solo narration) has no relation to keep and read as a false ERROR. A track in no
    // sequence keeps the old pair-with-everything behaviour; single-sequence projects pair
    // exactly as before.
    const namesByRef = trackNamesByRef(project);
    const groups = project.sequences.map(({ mediaRef: { id } }) => ({ id, names: namesByRef.get(id) ?? new Set<TrackName>() }));
    // the sequence both are in; null: they are in different ones; undefined: one of them is in none
    const sequenceWith = (A: TrackName, B: TrackName): SeqRefId | null | undefined => {
      const inA = groups.filter((g) => g.names.has(A));
      if (inA.length === 0 || !groups.some((g) => g.names.has(B))) return undefined;
      return inA.find((g) => g.names.has(B))?.id ?? null;
    };
    for (const [i, [A, segsA]] of played.entries()) {
      for (const [B, segsB] of played.slice(i + 1)) {
        const sequence = sequenceWith(A, B);
        if (sequence === null) continue;
        for (const sp of syncSpans(segsA, segsB)) {
          issues.push({
            rule: "track-sync",
            severity: "error",
            at: atSeq(sp.s0, sp.s1),
            message: `tracks "${A}" and "${B}" out of sync — relative offset up to ${Math.abs(sp.maxRel).toFixed(2)}s (${A} ${sgn(sp.offA)}, ${B} ${sgn(sp.offB)})`,
            subject: sequence ? { is: "sequence", id: sequence } : { is: "document" },
            which: `${A}+${B}`,
            fixable: false,
            data: {
              trackA: A,
              trackB: B,
              seqStart: sp.s0,
              seqEnd: sp.s1,
              relOffset: sp.maxRel,
              offsetA: sp.offA,
              offsetB: sp.offB,
            },
          });
        }
      }
    }
    return issues;
  },
});
