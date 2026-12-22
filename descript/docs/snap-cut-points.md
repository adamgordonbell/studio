# Snap cut-points — design + test cases

Design notes and concrete test cases for improving energy-snap boundary
placement in the build (`lib/build/place-edges.ts`). The stages an edge goes through today, in
order and with the reason for the order, are the two lists `START_STAGES` (`lib/build/start-edge.ts`)
and `END_STAGES` (`lib/build/end-edge.ts`); `BUILD_EDGE_DEBUG=1` prints which of them moved each edge. Reviewed visually in the Folded Source
Timeline viewer (`descript fst`). See [folded-source-timeline.md](folded-source-timeline.md).

## Scope

- **v1 (build this): per-track WORD-boundary snapping.** Snap each kept edge on
  its speaker's own track, to the lowest minimum within a neighbour-bounded
  (~word-length) window, biased in the edge's direction. Word boundaries only —
  do **not** venture past the word bound. Flat-loud regions take the lowest
  available minimum and stay loud→loud flagged (honest, not pretended-clean).
- **v2 (deferred): coarse phrase-reach.** A *separate* later stage that uses
  coarser RMS to venture farther toward a phrase edge when one exists. Left out
  of v1 deliberately. This (not per-track) is the lever for the "reachable breath"
  seams — see Forecast below.

## Forecast findings (2026-06-23, premortem against a real episode + cases A/B/C)

Validated the strategy against the live data before building. Outcomes:

- **Shared clock holds (H1 refuted).** Per-track RMS, combined RMS, and tau
  `offset` share one time axis (track time = sequence time) for a co-timed two-mic capture.
  *Only* safe under the no-spacers/no-speed identity remap
  (`resolve-formatted-words.ts:119-128`) — add an assertion if edited / non-co-timed
  sources ever feed this path.
- **Per-track is a minority lever (H4 confirmed).** Of the 10 loud→loud seams in
  draft2-merged, per-track genuinely helps **~4**; the other **~6** are
  single-speaker loud→loud (kept speaker still talking through the window), where
  per-track energy == combined and per-track does nothing. v1 still improves those
  by placing the *word* boundary better; it does not claim to make them clean.
- **Always-snap to the *valley* is correct; window-argmin is the trap (H5 — resolved
  by targeting the nearest valley).** Cutting at the local minimum (inter-word dip)
  minimises the splice discontinuity even when the dip is well above silence — a
  non-silent valley is still the right cut vs a mid-word point. The H5 danger (a
  window minimum **+4 dB louder** than the edge) comes from taking the *global
  argmin of a wide window*, which can wander to a louder spot — avoided by finding
  the **nearest valley to the boundary**, not the global min. The loud→loud flag is
  **separate, informational** (mark "may be audible, review"), not a gate on the
  snap. 6/10 seams have no genuinely-low dip — they still snap to their best valley
  and stay flagged for manual review; v2 breath-reach is what would actually clean
  them.
- **Per-track is implementable (H2 refuted).** Small plumbing: stop discarding the
  per-track RMS in `audio-energy.ts`; `snapThreshold` is already per-array;
  the match needs a small `speakerId` add to pick the track.
- **Snap-after-merge re-tunes merge (H3-Q1 confirmed).** The merge contiguity test
  reads **snapped** `offset`/`duration` today; `BRIDGE_SPEECH`/`BRIDGE_SILENCE` were
  tuned on snapped gaps (snap shrinks gaps up to ~0.6s). Reordering to merge-on-raw
  re-tunes it silently — re-derive the gap thresholds for raw word gaps, or snap
  only the contiguity-test edges while deferring the committed edge. Anchor remap
  is order-independent (safe); bridge-across-intended-cut is pre-existing, not new.

## The two improvements (in priority order)

### 1. Per-track minimum finding (the big one)

Today the energy used for snapping is the **combined max-energy** envelope
(`lib/audio/audio-energy.ts` — "max energy across all tracks at each sample").
In overlap / crosstalk regions (both speakers active) the combined signal never
dips, so there is no trough to snap to even with a wide search window.

**Rule:** snap each edge on the **track of the kept boundary word's speaker**,
bounded by that **same speaker's** neighbour word — not on the combined envelope.
In overlaps the other speaker's fill is silent on the target track, so the real
boundary trough is present and usually *near*. We accept cutting through the
other speaker's background word (the kept content's speaker is what matters).

Pieces already exist: `audio-energy.ts` builds per-track RMS arrays *before*
max-combining them (today discarded after combining — keep them, keyed by track
mediaRef). The boundary word's track is known: alignment words carry `speaker`;
per-track `formattedWords` carry `trackIndex` (this is `srcWords.k` in the viewer).
Threshold (`max(p10×3, p90×0.05)`) must be computed **per track** (each mic has its
own noise floor). A clip whose two edges belong to different speakers (common
after a merge) snaps each edge on its own speaker's track.

### 2. Word-boundary snap (v1) — the fine pass only

For each kept edge, on the speaker's own track (improvement 1):

**Target the relative trough, not silence.** Always snap the edge to the nearest
**local RMS minimum** (a valley: descends-then-ascends) adjacent to the word
boundary — the inter-word dip just outside the kept word. This is the
lowest-amplitude point near the boundary, so the splice discontinuity there is the
smallest available — the prior word trails off, the next starts clean. It is a
better cut than the alignment's mid-word point **even when the valley is well
above silence** (e.g. −30 dB). The absolute level does not gate the snap; we
always move to the valley. (Picture: cut sits mid-"he's"; move it to the dip right
before "the" starts — not silent, but clearly the right cut.)

- **Local minimum, not window-argmin.** Find the *nearest valley to the boundary*
  (toward the next/prev word onset), not the global minimum of a wide window —
  the global argmin can wander to a *louder* spot (Forecast saw a window min
  +4 dB louder than the edge). If the edge already sits in a valley, stay.
- **Direction bias:** end → look forward past the word for its trailing dip;
  start → look back for the dip before the onset (the alignment mark tends to land
  *inside* the word).
- **Soft neighbour bound:** bound the search at the adjacent same-speaker word, but
  allow a small bleed (~tens of ms) *into* that word — alignment marks aren't
  exact, and the true trough can sit just inside the next word. Stay within word
  bounds; do not venture toward a phrase edge (that's v2).

The **loud→loud flag is separate and informational** — it does not gate or move
the snap. A non-silent valley still gets cut *and* may still be flagged "audible,
review me." Both true. (This refines the earlier "honesty gate" framing: we always
snap to the best valley; the flag is just review metadata.)

The window width stops being delicate once the **neighbour bound** is in place.
0.3s alone proved too small in some cases (case A was a *track* problem, not
width) — bound by the neighbour and allow a generous max (≥0.5s) rather than a
hard 0.3 cap.

Resolution: fine RMS is 10ms today (`HIGH_RES_HZ = 100`). Optionally bump to 5ms
(`HIGH_RES_HZ = 200`, ~4MB/90min) to sharpen the argmin.

### 2b. Coarse phrase-reach (v2, DEFERRED)

A separate later stage: box-smooth the same RMS (~60–80ms) and venture farther
forward (past the word bound, up to `MAX_EXPAND`); smoothing erases between-word
gaps so only phrase-sized pauses survive as minima. If a genuine sustained
sub-threshold trough exists there, ride to it — "one small breath off a clean
end" → end of phrase. This is the lever for the ~4 "reachable breath" seams the
Forecast identified. **Not in v1.** Coarse is just a box-average of the fine
array — no second cache — when we get to it.

### Build it in the viewer first

`/snap-candidates?comp=` computes the per-track v1 word-boundary candidate for
every clip edge (lowest-in-bound, biased, neighbour-bounded), plus whether the
honesty gate would flag it loud. Overlay on the source panel next to the current
build cut + the kept speaker's band, so the window/threshold params are tuned
visually on real seams — and so cases A/B/C act as regression fixtures — before
the change touches the build path. (Coarse phrase-reach candidates are v2.)

## Strategy: two signals, ordering, residual cleanup

Three realizations shape the pipeline. Write/agree these before implementing.

### S1. Placement vs. silence-carry use DIFFERENT signals

Two distinct operations happen at an edge, and they must not share a signal:

- **Cut PLACEMENT** — *where* the speaker's word begins/ends. Use the **per-track**
  RMS of the kept boundary word's speaker (cases A/C). On the combined envelope
  the trough is hidden by the other speaker.
- **Silence CARRY** — *how much* leading/trailing silence (PRE_ROLL / trailing
  breath) to ride past the word. This must use the **combined** RMS, and may only
  extend while the **combined** is sub-threshold (nobody talking). Carrying
  silence by the per-track signal would pull in the **other speaker**: in case C,
  Host's track is "silent" 0.3s after "guy…", but the combined has Guest's "I didn't
  know…" there — carrying that 0.3s would include Guest's words that don't belong.

So: **place on the speaker's track, carry on the combined.** In overlaps the
combined goes non-silent immediately, so the carry is ~0 and the cut sits right at
the speaker's word boundary (the correct, tight result). Silence-carry is only
generous where the combined is genuinely quiet (no crosstalk) — exactly when it's
safe.

### S2. Snap AFTER merge, only on real cuts

Today: snap each run's edges, then the merge post-pass collapses contiguous
same-ref taus. Snapping edges that are about to be dissolved is wasted and can
introduce overlap (duplication) or gaps at a boundary that wasn't going to exist.

Reorder to: **build raw specs → merge → snap.** Merge decides structure from word
adjacency (b starts forward of a, contiguous / bridgeable). What survives is the
minimal set of continuous source reads; the boundaries *between* survivors are the
**real content cuts** — the only edges that need snapping. Internal joins are gone,
so there's no duplication risk to manage and no snapping work on lossless joins.
Per-track placement + combined carry then apply to each surviving tau's start
(its first kept word's speaker) and end (its last kept word's speaker) — which may
be different speakers after a merge.

### S3. Residual loud→loud = review queue (not a failure)

Per-track snapping deliberately **catches crosstalk that belongs** — at a real cut
in an overlap, the kept word sits on top of the other speaker, so the tight,
correct cut still ends/begins over the other speaker's voice. Some of these will
still be flagged loud→loud by `tau-suspect-seam`, because they genuinely are. That
is expected, not a bug:

- Either a **later auto stage** cleans specific patterns (TBD — e.g. duck/trim the
  caught crosstalk fragment), or
- the loud→loud lint becomes the **manual review queue** — the FST viewer's
  Problems panel lists exactly the seams a human should audition and hand-fix in
  Descript. After auto per-track snapping, the *remaining* flags are the genuinely
  hard ones (no clean cut exists, or caught crosstalk that should stay).

### Resulting pipeline

```
locate draft → raw run specs (alignment word times, small margins)
  → MERGE (collapse contiguous same-ref forward taus; bridge short gaps)
  → SNAP each surviving tau's real-cut edges:
        placement = per-track argmin on the kept boundary word's speaker,
                    neighbour-bounded (same-speaker), forward/back biased
        carry     = extend on the COMBINED only while combined < threshold
  → lint loud→loud on the result = manual review queue (+ optional auto cleanup)
```

## One recording at a time

An edge is compared with the sound and the tiles of the recording its clip plays (all the tracks of
that sequence), and of no other: narration recorded on its own has its own clock, and a word of it at
the same number of seconds is not there. `cli/edge-sources.ts` gives one `RecordingSound` per
recording. A voice with two tracks in it is one voice that talks when either does.

## Test cases (one merged draft of a long two-speaker interview)

Track index: **k=0 = Host**, **k=1 = Guest** (the kept speaker in case A).

### A. Overlap start-edge — must snap on the kept speaker's track

Clip 345, **sourceStart = 5505.876 (91:45.88)**, combined ref.
The alignment boundary landed **inside Guest's first kept word** "There"
(5505.821–5505.941, k=1), 0.055s in. Around the boundary:

```
t=5505.646 e=5505.726 k=0 'he,'      ← Host, continuous across the boundary
t=5505.786 e=5505.876 k=0 'look,'    ← Host
  ── cut at 5505.876 ──
t=5505.821 e=5505.941 k=1 'There'    ← Guest, the kept word (cut lands inside it)
t=5505.961 e=5506.042 k=1 'you'
t=5506.042 e=5506.181 k=1 'go.'
t=5506.246 e=5506.256 k=0 'he'       ← Host keeps going ("he won.")
```

- **Combined energy:** loud continuously (Host) → no trough near the boundary at
  any window width. Snapping on combined fails (the earlier "0.3 wasn't enough").
- **Guest's track (k=1):** clean silence before "There" — correct cut is ~0.06s
  *back* into that silence. Near, unambiguous.
- **Expected:** per-track start-snap on k=1 moves the edge back to Guest's onset
  silence (just before 5505.821). Width is not the issue here; the track is.

### B. Loud→loud end-edge — reachable breath past TRAIL_KEEP

Clip 40 → 42 seam, **out 318.71 (5:18)**, combined ref.
Clip 40 ends src 740.541 at **−28 dB (loud)**; 2.42s removed; clip 42 starts src
742.960 at −35 dB. Lint: `loud→loud seam — breath dip −50dB @+0.32s reachable`.
End-snap clamped at `TRAIL_KEEP` 0.3s (breath is at +0.32s, 2 buckets past the
cap) and/or failed the sustained gate → ended loud. **Expected:** end-snap
reaches the reachable sub-threshold breath dip (the coarse phrase-end pass), not
a hard `TRAIL_KEEP` clamp in loud audio. 10 such loud→loud seams in draft2-merged
(via `/lint?comp=draft2-merged`).

### C. Overlap end-edge — mirror of A, snap on the kept speaker's track

Clip 163, **sourceEnd = 2476.785 (41:16.78)**, combined ref.
The kept text ends "…he's the **guy…**" — all **Host (k=0)**, whose last word ends
at 2476.785 and decays cleanly to silence. **Guest (k=1) starts "I didn't know I'm
reading for a part." at 2476.789**, ramping up across the boundary:

```
t=2476.486 e=2476.545 k=0 'the'
t=2476.605 e=2476.785 k=0 'guy...'   ← Host, last kept word (decays to silence)
  ── cut at 2476.785 ──
t=2476.789 e=2476.969 k=1 'I'/'didn't' ← Guest ramps up across the boundary
t=2477.269 e=2477.529 k=1 'reading'
```

- **Combined energy:** Guest's ramp hides Host's clean end → end looks loud/ambiguous.
- **Host's track (k=0):** "guy…" decays to silence right at the boundary — the end
  is *already close to right*; you can only confirm/place it on Host's track.
- **Expected:** per-track end-snap on k=0 confirms the edge at Host's decay
  trough (≈ the existing cut, maybe +a hair for the breath). Symmetric to case A
  (start edge on Guest's track). Together A+C show both edges need per-track snap
  keyed to the kept word's speaker.

## The build never adds a word

The last placement step slides a cut that is still loud to the nearest quiet dip. It stops at
the neighbouring word: an end may not pass the next word's onset, a start may not go before the
previous word's end. A slide that crossed one would play a word the draft cut, and a composition
is held to its draft's words. A cut with no quiet inside those bounds stays where it is and the
cut-sound lint reports it.

## The last stage: the word's tile can hold more than the word

Placement starts from the labeling's word tile, and the tile follows the alignment, which here and
there stretches a word over the pause after it or the noise before it. On episode 122 (draft7) the
tile of "…go to bed at 8:00." ran 0.85 s past the sound, up to the next word, and the cut sat in
the other speaker's noise; the tile of "And" started on 0.3 s of breath. The last stage of each edge
(`next-sound` of an end, `at-word` of a start) reads the kept speaker's own level inside that stretch:

- **End.** From the kept word's start, find where the kept track goes quiet for 0.15 s (the word
  is over). If another track sounds before the edge (level over −40 dB, or, with labels, one of
  its word tiles or a noise tile louder than −45 dB starts), and the kept track stays quiet up to
  that sound, the end moves to just before it, keeping at least 0.1 s of the pause. A clean
  stretch keeps its edge; a kept track that sounds again first (the word may go on) keeps it too;
  an end the slide placed is left alone.
- **Start.** If the start sits ≥ 0.1 s before the kept word's alignment onset, everything between
  is ≥ 10 dB quieter than the word, and a quiet dip (≤ −40 dB) lies within 0.15 s before the
  onset's 50 ms pre-roll, the start moves to that dip. With labels the stretch must hold (or
  touch) one of the kept speaker's noise tiles and no other word tile of theirs. No dip, no move.

Without labels both run on the level alone (and the alignment's word times); without per-track
energy nothing changes. On draft7 this moved 24 edges (19 ends, 5 starts), removed 3 cut-sound
rows and added none.
