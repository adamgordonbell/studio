# Match pipeline — a way to think about it

> **Status: exploratory lens, partially validated.** This is a way of reasoning about the matcher. Captured 2026-05-05 while brainstorming whether the tier stack could be simplified. The current pipeline is documented in [`match-pipeline.md`](match-pipeline.md). Read this when you're tempted to add another tier and want to first ask whether the architecture is the right shape.
>
> **Two of this doc's predictions landed in the 2026-05 deletion** (justified by `--cascade-debug` evidence across a long interview, two variants of a short one, and a solo video recording):
> - "Tier 2b is 'substring first-occurrence on whole alignment.' If it's underperforming, delete that cell." → **deleted**, 0 wins on every corpus.
> - "Tier 1 is 'sandwich on combined alignment.'… delete sandwich." → **deleted**, 0 unique wins on every corpus, every win subsumed by another Step.
>
> The LLM tier is now off unless asked for, and there are Steps this page does not know ([match-pipeline.md](match-pipeline.md)). Iteration policy is still sequential-with-fallthrough; the "real" architectural moves (galloping, anchor-first, Viterbi) remain unbuilt.

## The conflation

The current pipeline has 6 match tiers + 1 reconcile post-pass + 1 ellipsis warn pre-pass. Each tier is a single dispatch entry like "if Tier 0 misses, try Tier 1, else Tier 2." When we hit an ambiguity, the natural response is "add another tier." Over time the cascade grows.

This is a smell. The smell isn't tier count — it's that each tier is conflating **three orthogonal things** into one entry:

1. *What strategy* are we using to decide if text matches?
2. *What slice of audio* is the strategy looking at?
3. *In what order* do we apply combinations of (1) and (2) across the document?

When all three are baked into a single dispatch entry, "add a tier" is the only knob. Untangling them gives more knobs and reveals which cells of the matrix we've actually been sampling — and which ones are missing.

## The three dimensions

### A. Match strategy

How do you decide if a piece of draft text matches a piece of alignment text?

- Exact substring (after normalization)
- Substring-with-skips (a.k.a. "needle with gaps" — what Smith-Waterman is approximating)
- Sandwich substring (current text + prev + next concatenated, exact, must be unique)
- Embedding cosine (semantic similarity at chunk granularity)
- LLM extraction (model gets text + draft, returns passage verbatim)

Each is conceptually a pure function: `(draftText, alignmentSlice) → MatchResult | null`.

### B. Search scope

What slice of the alignment do we feed the strategy?

- Whole transcript
- Forward window from time `T` (next 60s after priorEnd)
- Bounded range `[T1, T2]` (e.g., between two known anchors)
- Backward window from `T` (currently unused; matters for callbacks)
- Speaker-filtered subset (per-track)
- Combined cross-speaker alignment

Each scope is a function: `(alignment, currentState) → AlignmentSlice`.

### C. Iteration / control flow

In what order do we visit segments and apply (strategy, scope) combos?

- Sequential: line-by-line in draft order. Today's main loop.
- Anchor-first: find easy unambiguous matches anywhere, fill in around them.
- Greedy gallop: after a match, extend forward until extension fails, then advance.
- Joint optimization (Viterbi-style DP): pick the global best assignment.

The iteration policy maintains state — what's already matched, what hints to feed forward — and decides which (strategy, scope) to try at each step.

## The tiers this was written about, as cells in this matrix

| Tier | Strategy | Scope | Iteration role |
|---|---|---|---|
| 0 (next-line) | substring + SW | forward-60s from priorEnd, speaker-filtered | sequential, try-first |
| 1 (wide-context) | sandwich substring | whole combined-alignment | sequential, after Tier 0 fails |
| 2a (unique) | exact substring (must be globally unique) | whole speaker-alignment | sequential, after Tier 1 |
| 2b (short-phrase) | substring first-occurrence | whole speaker-alignment | sequential, after 2a |
| 2c (embedding) | embedding-cosine threshold | whole speaker-alignment, chunked | sequential, after 2b |
| 2d (LLM) | LLM extraction | embedding-narrowed window | sequential, after 2c |

Two observations:

1. **Every tier is sequential-with-fallthrough.** We've never sampled any other iteration policy. The orchestrator hardcodes "draft order, try strategies in fixed order, hint via priorEnd."
2. **The (strategy × scope) matrix is sparsely sampled.** Most cells aren't filled. The cells we did fill were ad-hoc choices.

## What becomes expressible if we untangle

Things that today require new tiers, but in this factoring are just new cell choices:

- **Anchor-bounded LLM**: short ambiguous quote, scope = `[prev_anchor.end, next_anchor.start]`. Today's LLM tier is whole-transcript; this is a cell that doesn't exist.
- **Backward search after gallop fail**: current segment didn't fit forward; maybe it's a callback. Same strategies, just a backward scope.
- **Parallel strategies, pick best**: run substring + embedding + sandwich on the same scope, take the highest-confidence result. Today the cascade is sequential by construction.
- **Galloping**: same strategies and scopes as today, *different iteration policy*. Visit segments in match-extension order rather than draft order.

## What becomes deletable

When tiers are just (strategy × scope × position-in-policy) cells, removing one is local:

- Tier 2b is "substring first-occurrence on whole alignment." If it's underperforming, delete that cell. No reorganization.
- Tier 1 is "sandwich on combined alignment." If anchor-first iteration gives every short segment a bounded scope, sandwich becomes redundant — replace with "exact substring on bounded range," delete sandwich.
- ELLIPSIS-WARN exists because pieces match independently. With anchor-or-gallop iteration, siblings co-constrain by construction — the warn becomes structurally impossible, delete it.
- `reconcileOverlaps` exists because parallel-line matches can overlap. Galloping merges them at match time; reconcile shrinks to "same-speaker-nested flag" only.

## The caveat: iteration policy is where the hard problem actually is

Strategies and scopes are easy abstractions — pure functions, plug-and-play. Iteration policy is where the algorithmic choice lives:

- Sequential is simple but blind to downstream evidence. Short ambiguous lines get matched before their disambiguating neighbor is seen.
- Anchor-first uses downstream evidence but needs a confidence threshold for "anchor."
- Galloping is anchor-first plus extension; same problem but more local.
- Viterbi DP is the principled answer but parameter-sensitive (how do you score "good ordering"?) and harder to debug per-segment.

Factoring doesn't pick a policy. It just makes it clear that the policy is **the** decision and the rest is plumbing.

## Specific ideas we considered (and where they landed)

These came up in brainstorming. None are committed; recorded so future-us doesn't re-tread.

- **"Vectory" next-line (Shape A: embedding picks chunk, lexical carves boundaries)** — Doesn't add signal beyond today; rejected.
- **Fast-LLM next-line (Shape B)** — Real accuracy improvement but operationally complex (second LLM dependency, second cache); only a simplification if we *also* delete Tier 1 + ELLIPSIS-WARN + SW traceback in exchange. Trade is real but unsexy in isolation.
- **Ellipsis as wildcard** — Pass `"A ... B"` as one query; match A + gap + B as a single span. Solves the ellipsis-short-piece case structurally instead of via warning.
- **Greedy galloping** — After each match, try absorbing the next line. Smallest architectural change with biggest deletion payoff (kills ELLIPSIS-WARN, most of reconcile, some of Tier 1).
- **Anchor-first iteration** — Find easy matches anywhere, then fill bounded gaps. Bigger change than galloping; subsumes more.
- **Viterbi joint DP** — Cleanest theoretical answer; needs a scoring function to balance match quality vs ordering monotonicity; harder to debug per-segment.
- **Single LLM call over whole draft + transcript** — One call returns all matches. Possible with 1M-context. Cache invalidates on any draft change. Trades observability for unification.

## How to use this doc

If you're about to add a tier, ask:

1. What strategy am I really adding? (Is it new, or a known one in a new scope?)
2. What scope am I really applying it on? (Is the scope new, or a strategy-strategy combo we haven't tried?)
3. Am I changing iteration policy, or just the strategy table?

If the answer to (3) is "just the table," the addition is local. If it's "actually I want to change when this gets tried relative to other things," that's an iteration-policy change and probably the right place to think hard before adding.

If you're about to delete a tier, ask the same questions in reverse — what cell am I removing, and what subsumes it?
