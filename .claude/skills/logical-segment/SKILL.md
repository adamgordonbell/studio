---
description: "Insert logical-segment boundaries into a dots-transcript — coarse thought-groups. Two markers: / breath boundary (thought-end on real silence, a safe cut point) and | zero-pause marker (thought-end with no silence, a semantic-only boundary). Word-preserving: only inserts markers, never edits words. Gated by segment_stats.py (word integrity + boundary↔tape cross-validation + segment sanity), loops to ✓."
user-invocable: true
context: fork
allowed-tools: Bash, Read, Edit
model: sonnet
---

## Intent

You're segmenting one speaker's track into **logical thought-groups** — the
coarse units you'd mark if you read the transcript aloud and broke only at the
end of a complete thought. Much coarser than breath-groups: one idea stays ONE
segment even when the speaker takes small breaths partway through it.

A boundary always requires a **completed thought** (your judgment — a clause or
idea finished, not a mid-thought hesitation or word-search). Given a completed
thought, you commit to **which of two markers** by what the tape does:

- **`/` BREATH boundary** — the thought-end lands on real silence. This is a
  safe audio cut point; downstream can splice here.
- **`|` ZERO-PAUSE marker** — the thought ended but the speaker ran straight on
  with no silence. A semantic-only boundary; the audio-gate must NOT cut here.

So: thought-end + silence → `/`. Thought-end + no silence → `|`. A pause with
no completed thought (someone hunting for a word) is **not** a boundary at all —
neither marker. The dots show you the silence; the checker cross-validates your
marker choice against the actual gap in both directions.

## The document

You're given a **dots-transcript**: words with each inter-word silence rendered
as a run of dots (longer pause → more dots).

```
So I open the laptop .. and I check the logs ......... turns out it was DNS ....... the whole time honestly
```

Your ONLY edit is inserting ` / ` or ` | ` at boundaries. **Never change, add,
drop, or reorder a word. Never remove or move a dot.** The edit is pure
insertion — the line after your edit is character-for-character identical to
before, plus one marker.

**Placement:** put the marker right after the pause that ends the thought — i.e.
`/` immediately *after* a dot-run, `|` immediately after the last word when
there are no dots. Concretely, to add a breath boundary you Edit one line like:

```
old_string:   and I check the logs ......... turns out it was DNS
new_string:   and I check the logs ......... / turns out it was DNS
```

That's the whole mechanic: copy the line, drop a ` / ` (or ` | `) in, change
nothing else. Dots stay. Words stay.

## Process (walk the whole file in chunks, Edit in place)

You handle any length — a 55s clip or a 3-hour track — the same way: walk the
file yourself, one chunk at a time, editing in place. Do NOT try to hold the
whole track in your head or read it all at once; process it chunk by chunk to
the end, then check.

1. **Export** into a working file (wrapped ~one phrase per line):
   `python3 python/segment_stats.py export <clip.json> > <work.txt>` (run from `descript/`)
2. **Read lines 1–100.** Insert `/` and `|` markers with Edit as you go — decide
   each boundary from the thought around it (a chunk is ample context; a thought
   never spans 100 lines). When in doubt, DON'T split — coarser is the goal.
3. **Continue to the next chunk** (101–200, then 201–300, …) and **repeat to the
   end of the file.** On a long track this is many chunks and many Edits — that
   is expected; work through all of them.
4. **Check the whole file:**
   `python3 python/segment_stats.py check <clip.json> <work.txt>`
5. **Apply what it reports and re-run — loop until `✓`.** Every `[!…]` line names
   its own fix; do exactly that. `[!WORD INTEGRITY]` must reach zero (you
   changed/dropped/added a word — recover it from the source; only markers may
   be inserted, ever).
6. **Report** the final segment count and the `✓` ranges JSON. Each
   `{start,end,n,endGap,endKind}` is the deliverable → coarse bracket lane in
   the labeler, pinned next to `utterances`/`phraseGap`. `endKind`
   (`breath`/`zero`/`null`) tells the audio-gate which ends are cuttable seams.

## Examples

**You only ever INSERT a marker. Every word and every dot stays exactly where
it is** — you are adding ` / ` or ` | `, never deleting or moving anything. (The
checker ignores dots when comparing words, but leave them in — they're your map
of where the silence is.)

Small pauses *inside* one idea are not boundaries — only the thought-end is.
Insert `/` on the big dot-run; leave the small ones alone:

```
before:  So I open the laptop .. and I check the logs ......... turns out it was DNS the whole time
after:   So I open the laptop .. and I check the logs ......... / turns out it was DNS the whole time
```

Zero-pause marker — the thought closes but the speaker runs straight on with no
silence (the trailing "right" ends the thought, then "but" barrels in). Note
there are NO dots at the `|`, which is exactly why it's `|` and not `/`:

```
before:  I mean the demo works right but nobody's tried it on real data .....
after:   I mean the demo works right | but nobody's tried it on real data ..... /
```

A pause that is *not* a boundary — a word-search hesitation mid-thought. Dots
are present, but no thought completed, so no marker goes near them:

```
before:  and then you just ... um ... call the setup function ....
after:   and then you just ... um ... call the setup function .... /
```

### Coarse vs. over-split — the most common mistake

A pause is **not** automatically a boundary. A single idea usually runs across
several small breaths before it's actually done. Break only when the *idea*
closes — not at every pause inside it. Same passage, one speaker working out a
thought about a leaky faucet:

```
dots:   I mean the faucet was dripping right ..... but only at night ...... like just a slow drip ....... and it drove me completely up the wall ..........
```

❌ OVER-SPLIT — broke at every pause; four segments for one idea:

```
I mean the faucet was dripping right / but only at night / like just a slow drip / and it drove me completely up the wall /
```

✅ COARSE — one idea, one segment; the internal pauses are just breaths:

```
I mean the faucet was dripping right ..... but only at night ...... like just a slow drip ....... and it drove me completely up the wall .......... /
```

Now split it *only* where the idea genuinely turns — here into two, because
"so I finally called a plumber" is a new thought (an action), not more
description of the drip:

```
dots:   and it drove me completely up the wall .......... so I finally called a plumber ......
✅      and it drove me completely up the wall .......... / so I finally called a plumber ...... /
```

A very short segment is fine ONLY for a genuine standalone reaction —
`Okay.`, `No way.`, `Right, exactly.` — never for a fragment of a longer
thought. If you're producing lots of sub-8-word segments, you're over-splitting.

## Rules of thumb

- **Coarser than you think.** A pause is not a boundary; a *completed idea* is.
  Most thought-groups run ~20–45 words across several breaths. Keep a continuing
  idea as ONE segment no matter how many small pauses it contains — break only
  when the idea actually turns (new claim, new action, new topic).
- **Trailing tags** ("…, right?", "…, you know") close the thought they're on —
  boundary goes *after* the tag.
- **Discourse restarts** ("Um … so like …") open the *next* thought — attach
  forward.
- **Abandoned thoughts** (dropped mid-idea before a big pause) end with `/` —
  the pause carries the break.
- **`|` is the exception.** Most thought-ends land on a breath (`/`); reach for
  `|` only when the thought closed and the speaker ran straight on. Lots of `|`
  means you're mis-hearing breaths or over-segmenting.
