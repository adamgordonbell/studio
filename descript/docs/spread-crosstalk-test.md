# Fresh-project test recipe — `spread-crosstalk`

How to validate `descript edit spread-crosstalk` (batch auto-resolve of crosstalk lint rows)
against a project that reproduces the *real* starting point: a fresh transcription with the
crosstalk still un-spread. Rule design: [crosstalk-turns.md](crosstalk-turns.md).

## Why a fresh project (not a clone, not the backup)

- A **clone of the real project** inherits its post-work state — the crosstalk is already handled
  in its draft, and the full-sequence comp is a single passthrough tau the detector skips. Nothing
  to test.
- The **`.debackup`** is inspection-only (see CLAUDE.md → Testing against projects). The 1-tau
  passthrough comp in the backup is exactly why the first offline pass had to split the tau to see
  any rows.
- **`descript create` from the source audio** gives a genuine pre-spread full sequence — the honest
  simulation.

## The two word-position sources (what the pipeline steps are actually for)

- **Detection** (`tauCrosstalkRule`) classifies crosstalk vs continuer off the project's
  **`formattedWords`** (Descript's marks). `repair-timings` de-packs the degenerate runs those marks
  contain (the bloated 2s word / packed sub-60ms runs) → better detection.
- **Spread placement** reads the **tiling labels** (`.labels/`, from `descript label`) for phrase
  edges — `spread-edits` `speakerCtx`, labels canonical, formattedWords fallback.
- Tiling labels are **not** written back into the project today, so detection does not benefit from
  them (an open follow-up). `repair-timings` is the current mitigation and is **not** obsolete
  (it fixes a different thing than tiling).

So the alignment prep is `label` (placement) + `repair-timings` (detection) — **no**
transcript clean, **no** `replace-sequence-transcript` (those are about cleaning text, which this
test skips).

## Gating risk — handled by the op (was the one real bug)

The crosstalk detector skips any composition with < 4 audio taus (`MIN_AUDIO_TAUS`, "skip seed/import
comps"). A freshly created + transcribed project's full-sequence composition **is** a 1-tau passthrough,
so a naive run finds **0 rows**. `spread-crosstalk` handles this itself: `withScannablePassthroughComps`
splits any single-tau comp whose tau references a **combined-sequence ref** into N contiguous taus for
detection only (the scan reads track RMS + words over the tau time ranges, so an even split changes
nothing but clearing the guard; spreads apply to the real unsplit doc via sequence-clock spans).

The sequence-ref set comes from `project.sequences[].mediaRef.id` — **not** a top-level `sequences`
array on the raw doc (there is none; reading `rawDoc.sequences` was the bug that made the first live
run return 0 despite the split being in place). Validated live on a throwaway project (2026-07-23): a
20-min slice → 13 rows found, applied, re-detect → 0.

## Recipe

Preconditions: Descript app open (JWT refresh); source WAVs available.

1. **Prep sources** — one WAV per speaker (the files the real project references): `host.wav`,
   `guest.wav`. For a fast first pass, slice a ~15–20 min crosstalk-rich window from both (same
   window both tracks).
2. **Create** the throwaway:
   `just descript create "spread-test" --speakers Host,Guest <host.wav> <guest.wav>`
   → uploads, triggers automatic transcription, builds sequence + composition.
3. **Wait for transcription** (async, minutes): poll `just descript info spread-test` until
   word counts populate. **Then check the gating risk** (comp tau count).
4. **Alignment prep** (skip clean):
   - `just descript label spread-test` — tiling → `.labels/` (spread placement + imprint).
   - `just descript repair-timings spread-test` — de-pack degenerate detection timings.
5. **Dry-run** — `just descript edit spread-crosstalk spread-test --dry-run` → N rows, per-row
   direction (the turn direction since 2026-12-03, see [crosstalk-turns.md](crosstalk-turns.md)), guard skips. Sanity-check N against the offline density (~1 row / 1.4 min).
6. **Apply** (throwaway only) — `just descript edit spread-crosstalk spread-test`.
7. **Verify**:
   - **Re-detect via the dry-run**, NOT `lint` — `just descript edit spread-crosstalk spread-test
     --dry-run --sources <a.wav>,<b.wav>` → expect **0 rows** (post-apply the comp has spacer taus, so
     detection runs directly; same detector, so a clean 0 proves convergence). `descript lint --rule
     tau-crosstalk` currently **can't** be used here: it ignores `--sources` and skips per-track rules,
     printing a false "Clean".
   - FST: History shows N revertible/jumpable spread rows (the apply prints "Recorded N History rows").
   - Listen through; revert any bad ones (esp. the wordless-laugh rows the guard skipped).
   - `just descript dump spread-test --sequence` → confirm dominance-gated words resurfaced.
8. **Cleanup** — delete the throwaway project.

## Result — live validation, 2026-07-23

A 20-minute slice of one two-speaker episode, both tracks:
- `create` → transcribed (host 2656 / guest 1009 words); comp was a 1-tau passthrough (gating risk **real**).
- `label` (tiling + imprint) + `repair-timings` (de-packed 1 degenerate run).
- dry-run → **13 crosstalk rows, min-cost direction each, 0 skipped**. Labels sharpened phrase edges so
  cheapest-first mattered a lot (e.g. one row picked 0.60s over the 8.77s other direction).
  (That was the 2026-07-23 policy. Since 2026-12-03 `spread-crosstalk` applies the turn direction
  instead, cheaper or not: see [crosstalk-turns.md](crosstalk-turns.md).)
- apply → 13 History rows recorded, 7.6s total silence, committed live.
- re-detect (dry-run) → **0 rows**. Convergent.

The only bug was the sequence-ref lookup (see gating section). A 20-min slice → 13 rows tracks the
offline full-episode estimate (~1 row / 1.4 min).

### Follow-up — cut placement snaps to silence (2026-07-23)

Review of the applied spreads found two cuts (one on each speaker) landing INSIDE a voiced
orphan the transcript missed — the cut split an audible sound, which sounds bad and re-trips the
crosstalk lint. Root-caused at the **labeller**, not the spread: the old gap classifier collapsed each
inter-word gap to one silence/noise kind by majority vote, so the orphan was invisible.

Fixed at the label level (`python/tile.py` **tile-v12**): inter-word gaps are now sub-tiled into
silence + `noise` islands straight from the per-frame classifier. The island gate is
`NOISE_MARGIN_DB = 45` dB over the track's noise floor — chosen from the measured level split (the two
flagged orphans peak ~50 dB over floor; the off-mic bleed + word decay-ramps sit 30–40 dB), which cuts
the island counts on that episode from host 839 / guest 305 to host ~12 / guest ~45 while keeping the orphans. `spread`
then reads those islands (`phraseEdgeAnchor` in `lib/spread-edits.ts`) and places the cut TRAIL past
the outermost content edge — word OR noise island — so it lands in true silence, expanding OUTWARD past
the orphan instead of splitting it (dir=+1 → after it; dir=−1 → before it, so it moves with the phrase).

> **Superseded in tile-v14 (2026-12-04).** The 45-dB-over-floor gate stopped working once `ABS_FLOOR`
> clamped the floor to −60 dBFS (2026-09-25): the gate landed at −15 dBFS, speech-peak level, so almost
> nothing was ever `noise`. Islands are now marked by `mark_noise()` **after** `refine_edges`, with a gate
> that is within 25 dB of the track's speech level **and** 10 dB clear of the floor. See the docstring.

Live re-validation on a fresh throwaway project: **all 13 spreads land in silence, 0 split a noise
island**; the two flagged spots moved from mid-orphan (guest ~2.74, host ~172.92) to silence (guest 2.510
before the island, host 173.180 after it).

### Follow-up — the GRAZE (tight-seam) sibling rule + batch op (2026-07-24)

Crosstalk handles real talk-overs. The other end of the spectrum is the **graze**: the outgoing voice
hasn't quite cleared before the incoming one starts, so no clean cut seam exists ("take the host, you get
the guest"). A census of one episode found ~half of all turns run tighter than a 0.3 s seam — tight turns are the
*texture* of two people talking, not a defect — so a blanket rule is off the table. The targetable
subset is the near-zero collision band.

- **Detector** `lib/lint/rules/tau-tight-seam.ts` (`tau-tight-seam`, suspicion, needs per-track audio).
  Works at the **phrase level**: each track's loud (bleed-guarded) words are coalesced into phrases
  (contiguous runs bounded by `PHRASE_GAP` — the same minimum-silence boundary the spread itself moves),
  then at a speaker change the seam is measured **edge-to-edge** (outgoing phrase-END → incoming
  phrase-START) and flagged if in `(SEAM_MIN −0.1 s, SEAM_MAX 0.05 s)`. Phrase-level because spacing is
  only ever added at a phrase edge — so the detection unit must be the phrase too. A word poking into
  the other speaker's tail is **one** turn edge, not several word-crossings; and a fully-interleaved
  stretch coalesces into two deeply-overlapping phrases (seam ≤ SEAM_MIN) that fall through to
  crosstalk. Disjoint from tau-crosstalk **by the band**, "both talking at once" separates itself — no
  cross-rule dedup needed.
- **The minor-spread fix.** Same de-overlap machinery, sized to open the seam to `TARGET_SEAM 0.15 s`.
  A graze reports a WIDE span (word-start → word-end, so the phrase-edge anchors find both edge words)
  but a TINY real overlap, so `SpreadSpec.overlap` was added (defaults to `s1−s0`, unchanged for
  crosstalk) and the rule passes `max(0, −seam)` — without it `minimalShift`'s floor inflates every
  nudge into a full de-overlap (median d 0.58 s vs the intended ~0.2 s). A `MAX_MINOR_D 0.35 s` gate
  drops seams that still balloon (dense back-and-forth) as crosstalk's / manual territory.
- **Batch op** `lib/spread-tight-seam-edits.ts` → `descript edit spread-tight-seam <project>` (sibling of
  `spread-crosstalk`; latest-first, drift-compensated resolved rows with spacer ids). Tight-seam rows
  carry no turn, so this batch still takes the cheaper direction; `spread-crosstalk` takes the turn
  direction ([crosstalk-turns.md](crosstalk-turns.md)).
- **UI review** — the rule is in `allRules`, so FST surfaces the rows with the two priced resolve buttons
  (the button forwards `overlap` to `/edit/spread` so the applied d matches the price); each nudge is
  jumpable/revertible in History like a crosstalk spread.

Validation on a throwaway project (fresh 20-min slice, in-memory, no save): **16 findings → 16 applied,
0 skipped**, total silence **3.1 s** (~0.26% of a full episode), applied d 0.15–0.28 s (matches the
priced values), all 16 carry spacerIds; **re-lint drops 16 → 1** — the lone residual is a +0.044 s
borderline seam a downstream spread exposed (the *convergence* case, parked: opening one edge can
nudge a neighbour into the band). **Single-pass by design** (no fixpoint loop) — the op is re-runnable,
or the straggler is one jumpable FST row.

Phrase-level vs an earlier word-level cut of the same detector: findings 28 → 16 (−43%), silence budget
5.5 s → 3.1 s (−44%). Both effects compound — fragmented word-crossings collapse to one phrase-edge
finding, and phrase-edge overlaps are the true minimum, so each spread's `d` is smaller too.
