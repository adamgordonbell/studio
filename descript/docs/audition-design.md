# Audition range (Part 1: spec) + change preview (Part 2: open)

Status: **Part 1 BUILT** (2026-07-18) — all four slices, incl. the ⌘Z/redo re-arm
symmetry; gates green (check:client, full fst-edit-ui Playwright suite + audition coverage
for all four slices and both symmetry directions). Post-build review hardening (same day):
arming pauses+parks the transport (producers arm, Space plays — fixes F8-mid-play);
every pause clears the stop bound; the ⌘Z re-arm diff also reads refClips lane spans, so
length-preserving redact/restore undos re-arm too; fold.showRange grew arm:false for
navigate-only jumps (revert pre-jumps); band/grips render through a clamped compToX.
**Part 2 is deliberately vague** — direction and open questions only; do NOT build Part 2
from this doc.

Context: emerged from first live use of the edit-history work. It replaced a 1.5s
pre-roll on a lint click, half of an audition gesture whose other half (bounded playback,
replay, re-arm) didn't exist. The 1.5s survives as `AUD_ROLL` (`client/aud-policy.ts`).
Prior art in one line each: Audacity (Space plays the selection bounded and stops;
Shift+Space loops), Reaper (ONE draggable ruler range is both play bounds and loop),
Pro Tools (pre/post-roll around edit points), Premiere Shift+K (play-around: pre-roll
→ spot → post-roll, stop). iZotope RX is the workflow analog: walk a defect list,
bounded preview per selection, commit.

---

# Part 1 — the audition range (built)

> **Model revision 2026-07-18 (supersedes the roll/escalation design below where they
> conflict): the band IS the whole play region.** While armed, the playhead never
> exists outside the band — park at its start, play edge-to-edge, stop at its end,
> Space replays. There are NO pre/post-rolls outside the band and NO escalating
> replay. "Rolls" survive only as arm-time arithmetic: producers that arm a POINT
> (the post-Remove splice; a zero-width finding) widen it to ±1.5s so there is a band
> to listen to (`aud-policy.widenPoint`). A lint arm is the finding's span exactly; a
> gutter drag is exactly what was dragged. Possible future feature ("wider lint
> auditions"): a lint arms a wider band with the removal span highlighted inside it —
> not built.

## The object

ONE comp-time range owned by the transport. State (client/store.ts, PB
slice; use the CompTime brand at write sites):

- `audRange: [CompTime, CompTime] | null` — the armed band (= the whole play region)
- `stopAtC: CompTime | null` — bound the tick loop honors (the band end while armed)
- `stoppedAtEnd: boolean` — the last pass ran to the band end; Space here replays
- `audLoop: boolean` — loop toggle
- `audSource` / `audFinding` — the band's provenance (which producer armed it, and
  the lint row when it was a lint arm) — what Part 2's `C` dispatches on

`probRange` (fold.ts) and the audition range MERGE: a lint click arms the audition
range; the fold highlight renders from it. Do not keep two range concepts.

## Producers (three ways the range gets armed)

1. **Lint click / F8 walk** — arms the finding's comp span, exactly (a zero-width
   point finding widens to ±1.5s). F8/next re-arms on the new finding.
2. **Manual drag** — drag in a thin gutter strip at the top of the fold lane sets the
   range by hand (nudge a lint's edge, or audition unflagged material). Edge-drag to
   resize an existing range. Interaction precedent already in-repo: the marquee
   delete-range drag (same canvas, same hit-testing style) + probRange rendering.
   The gutter is AUDITION-ONLY: it never deletes or edits anything (rejecting
   Reaper's delete-time-selection foot-gun). Remove keeps acting on the lint row;
   delete-range keeps its own marquee gesture.
3. **Post-edit re-arm** — after an edit applies and the refresh lands
   (`awaitAppliedRefresh` in client/edits-controller.ts is the hook), re-arm around
   the SPLICE — a point, widened to splice ± 1.5s (the confirmation-listen window;
   the one place rolls exist) — so the first Space after Remove is the confirmation
   listen. The
   filler-cut path already computes the splice and reseats the view there
   (fold reseat in problems/edits flow). Comp times SHIFT under every edit: re-arm
   must recompute from post-refresh truth, never reuse pre-edit numbers.
   **⌘Z is symmetric**: after an undo's refresh lands, re-arm around the RESTORED
   region (and same for redo). Reject-and-reconsider must be as fluid as
   accept-and-continue — that symmetry is what makes optimistic committing cheap.

## Consumer: the transport (bounded playback — the missing primitive)

The comp transport's rAF tick (client/widgets/transport.ts) plays open-endedly; there
is no stop bound. Add `stopAtC` honored by the tick loop: when the head crosses it,
pause, set `stoppedAtEnd`, leave the head AT the band end (do not rewind — still
inside the band). Arming parks the head AT the band start; `playBand(from)` = play
from `from`, stop at the band end. Audio stays the ordinary `/audio` window path
(server-rendered from the live head) — this is REALITY listening; no preview
machinery is involved anywhere in Part 1.

If the armed band is wider than the audio window (WIN), the existing window-paging
in the tick loop already handles continuation — verify, don't rebuild.

## Keymap (each key one meaning; Space stays sacred)

| Key | With an armed range |
|---|---|
| Space | If playing: PAUSE (always — never mode-shifts). If `stoppedAtEnd` (or the head sits at the band end): replay the band from its start. If paused mid-band: resume from the head. |
| L | Toggle `audLoop`: at the band end, wrap to the band start and continue instead of stopping. |
| Esc | Disarm → normal transport. |

Disarm also on: any manual seek/click on the timeline outside the gutter, comp
switch, project switch. Arming replaces (one range ever).

With no armed range every key behaves exactly as today. The rest of the editor's keys:
[fst-triage-design.md → Keys](fst-triage-design.md#keys).

## Implementation corners (read before coding)

- **Space routing**: Space already dispatches comp-vs-source-lane by focus, and lint
  clicks deliberately do NOT move focus (see the hard-won comment around
  fold.ts:237–244). Bounded play must thread through the SAME dispatch — no parallel
  keydown handler. Esc similarly has an existing binding to check.
- **Post-edit ordering**: edit → optimistic apply → server confirm → refresh
  (`awaitAppliedRefresh`) → re-arm. Re-arming earlier reads pre-edit comp times.
  The audio windows are dropped as stale on edit (dropAudioWindows); first bounded
  play after re-arm will refetch — that's correct and existing behavior.
- **Escalation was removed** (2026-07-18 model revision): replay is plain replay.
  `audPass` and the wider pass-1 rolls are gone; `stoppedAtEnd` survives only to mean
  "Space replays from the band start".
- **Widget boundaries**: fold owns drawing + the gutter hit-testing; transport owns
  playback state; problems execs commands. Cross-feature calls go through the
  command table (registry.ts), same as `fold.showRange` does today.

## What Part 1 is FOR: the optimistic-commit triage cycle

Part 1 is not just nicer playback — it completes a triage loop that needs no preview
machinery at all, because apply + ⌘Z already IS apply-listen-revert (undo/redo never
log history rows; audio re-renders from the post-edit head within ~1–2s):

    F8 → Space (hear the problem) → Remove → [auto re-arm] → Space (hear the splice)
        → good: F8, next
        → bad:  ⌘Z → [auto re-arm] → Space (hear it back) → reconsider

Every step is one keystroke; no manual seeking anywhere. This is Descript's wizard
economy, user-paced, on the always-visible lint panel. The strategy it embodies is
OPTIMISTIC COMMITTING: lints are right most of the time, so commit cheap, confirm
after, undo rarely — rather than previewing before every commit. Whether a true
pre-commit preview (Part 2's `C`) is still needed gets decided by living with this
cycle: if post-commit rejection is rare and the ~1–2s audio refetch doesn't break
flow at filler-triage volume, Part 2 may never need building.

## Slices (cheapest first) and definition of done

1. **Bounded playback + lint arming**: `stopAtC`/`playBand`; lint click arms; Space
   plays the band edge-to-edge, stops at its end; Space-at-end replays; Esc/click
   disarms. DoD: click lint → Space → the finding's span → STOPS at the band end.
   Space again → replays. No manual seeking. Esc → Space behaves exactly as before
   (existing Playwright fold/transport specs stay green).
2. **Post-edit re-arm**: Remove → refresh lands → Space → splice ±1.5s → stops.
   ⌘Z undoes AND re-arms around the restored region (redo likewise) — producer 3's
   symmetry. DoD: Remove → Space hears the splice; ⌘Z → Space hears the material
   back in place; no manual seeking in either direction. Includes the ordering
   corner above.
3. **Loop toggle (L)**.
4. **Manual gutter drag** (create + edge-resize + its own disarm rules).
   DoD: drag → Space plays exactly the dragged range; drag never edits audio.

Gates per slice: `npm run check:client`, `just test-fst`
(the fixture on its own test port — never a server someone is editing on), plus new
Playwright coverage for slice 1 (bounded stop) and slice 2 (re-arm after cut).

---

# Part 2 — previewing a change (direction only; open questions)

The idea: with a range armed, a second key (working name `C`, from Audacity's cut
preview) plays the POST-EDIT HYPOTHESIS over the same window — alternate C / Space to
A/B hypothesis vs reality, then Remove commits what you just heard.

What we know so far (from talking it out, 2026-07-18):

- The per-track preview mixer (client/preview-schedule.ts + preview-player.ts, the
  A/B machinery) can express all three op shapes: redact = the existing RedactSpan
  gain dip (faithful — the real edit is a length-preserving gain-0 silence); comp cut
  = window slices with the span excised and the 5ms xfade stitching the seam (a naive
  seek over the rendered blob would ADD a click at the exact seam being judged — must
  not ship that); spread = re-timed slices (plan data already rides the lint row).
  The lane taxonomy (silence / cut / re-time) mirrors the action log's.
- Today's A/B goes unused because it has no transport affordances — no pause, no
  playhead, no visible bounds. Whatever ships must drive the SAME audition range and
  transport surface as Part 1, not a parallel fire-and-forget path.
- An alternative implementation is server-side "staged apply" (apply in memory, defer
  the Descript persist until confirm; discard = revert head to backendBase — the
  persist-failure machinery already distinguishes these). Real UI + real audio, but
  the most stateful feature this editor would have. Note: plain apply + ⌘Z already IS
  apply-listen-revert (undo/redo never log history rows); Part 1 may make it good
  enough on its own.

## Fine-tuning lint spans (the trim-mode discussion, 2026-07-18)

The common non-reject case in real triage: the lint is RIGHT but its span is slightly
off — the fix is a nudged cut, not a skip. Prior art is NLE **trim mode** (Avid
rollers; Premiere T): park on an edit point, keys nudge either edge by a grid unit,
with LOOPED playback around the point so each pass plays the revised cut. Plus DAW
**nudge** (Pro Tools/Reaper `,`/`.`) and **tab-to-transient** (edges jump to detected
boundaries). Ours should nudge by **snap-to-label-tile-edge** (word/silence
boundaries from .labels) — semantically meaningful movement ("include the word",
"stop at the breath") — with a modifier for raw-ms fine steps.

Both fine-tune orders already have their op — no new edit machinery:

- **Adjust-then-commit**: arrows nudge the armed audition range's edges; "remove the
  adjusted range" = the existing comp `delete-range` on [c0, c1] (the lint row's
  Remove keeps using the finding span).
- **Commit-then-trim**: the seam after a cut is already mouse-trimmable (ew-resize
  handles); keyboard nudge of the seam edge = the existing `edit.trim` with the edge
  moved one boundary. New keybinding only.

**The no-preview trick (why commit-then-trim needs no hypothesis audio):** after a
commit, every adjustment is itself a real edit, so every listenable state is REALITY
— there is nothing to preview. And the visibility worry ("easier to see where to cut
before the material vanishes") is already answered by the two-lane design: the fold
collapses a cut to a marked skip, but the SOURCE LANE never collapses — removed
material and the words past either edge stay visible one lane down (a lint click
already frames the matching source range). What commit-then-trim gives up is only
RHYTHM: each nudge is an apply + audio-refetch cycle (~1–2s), adjust-wait-listen
rather than Avid's tap-tap-tap inside a live loop.

**So the sharpest framing of what preview is for:** not correctness (optimistic
commit covers "was the lint right?"), not visibility (the source lane covers "what
did I remove?") — only ITERATION SPEED on a contested seam: loop-while-nudging,
where the mixer rebuilds the schedule instantly and the next loop pass plays the
revised cut. Preview is needed iff trim-the-lint mode with a live loop is wanted.
That's a luxury; whether it's worth building = how often the same seam gets trimmed
3+ times in real triage.

**Calibration by-product:** the action log ALREADY captures span corrections
implicitly — every resolved entry stores the finding span AND the applied lanes'
actual bands, and a post-commit seam trim lands as a manual trim row adjacent to its
cut row. A future pass can mine "where do lints miss, by how much, per rule" from
the existing log with no new capture. Explicit nudge events would only make intent
cleaner.

## Open questions (deliberately unresolved — do not build past them)

1. Mixer preview vs staged apply vs "Part 1's optimistic-commit cycle is enough" —
   decide AFTER living with Part 1. Measure two things in real triage: how often a
   commit gets rejected or re-trimmed 3+ times, and whether the ~1–2s audio-refetch
   cycle breaks flow at filler volume. Staged apply's felt latency is IDENTICAL to
   plain apply (persist was already background) — its only payoff is avoiding
   Descript commit churn, at the cost of the biggest state machine in the editor.
   Don't buy that insurance unless churn demonstrably hurts.
2. Playhead semantics per op: travel-with-lane-dip (redact) is clear; teleport at the
   seam (cut) needs a scheduleTime→compTime map; spread's playhead stands in time
   that doesn't exist yet (ghost segment? park? audio-only?).
3. Which rows get C at all in v1 (fillers only? redacts too?), and what C does with a
   manually-dragged range that has no lint attached.
4. Fidelity caveats to accept or fix: 1/√N mix scale vs server render, speed-taus
   gated out, decoded-buffer cache cap (8), spread window sizing (overlap + d + rolls).
5. Nudge keymap (which arrows own which edge), and whether fine-tune ships as
   adjust-then-commit, commit-then-trim, or both.
