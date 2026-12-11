---
name: review-dimension
description: >
  Type-safety audit. Calls desloppify to gather mechanical scan data
  (cast census, signature divergence, scan evidence), then dispatches
  a Claude subagent to review the codebase with that data as context.
  Use when asked to review types, audit casts, or find type-safety issues.
---

# Type Safety Review

## Step 1: Gather investigation data from desloppify

`desloppify` is a third-party scanner, not part of this repo (`pip install desloppify`). Run a scan to ensure data is fresh, then extract the type-relevant signals:

```bash
desloppify scan --path .
```

Then read these from the blind packet (`.desloppify/review_packet_blind.json`):

- `holistic_context.scan_evidence.systemic_patterns` — filter for `as_any_cast`, `any_type` patterns
- `holistic_context.abstractions.sub_axes.type_discipline` — current mechanical type discipline score
- `review_context.existing_issues` — filter for entries containing "type", "cast", "any", "signature"
- `dimension_prompts.type_safety` — the rubric (look_for / skip)

Also read the type_safety investigation batch from `investigation_batches` — it has `historical_issue_focus` with past findings and their status.

Summarize what you found into a compact investigation packet (not the raw JSON — a readable summary):

```
TYPE SAFETY INVESTIGATION PACKET
=================================
Mechanical signals:
  - as any casts: N files (list hotspots)
  - explicit any: N files (list hotspots)
  - signature divergence: (list any divergent function names)

Known open issues (from prior reviews):
  - <summary> in <file> — <status>
  ...

Type discipline score (mechanical): N/100
```

## Step 2: Dispatch the review agent

Launch a single Agent with `subagent_type: "general-purpose"`. The prompt should include:

1. The investigation packet from Step 1
2. The project-specific skip rules below
3. A clear task: explore the codebase, focus on type safety, report findings

### Subagent prompt template

```
You are reviewing the TypeScript codebase at {the repo root: `git rev-parse --show-toplevel`}
for type safety issues.

INVESTIGATION PACKET:
{paste the packet from Step 1}

WHAT TO LOOK FOR:
- `as` casts: is the cast necessary, or could the type be narrowed?
- `as unknown as X` double-casts: why can't the type flow naturally?
- Record<string, unknown> / [key: string]: unknown — justified or should be typed?
- Public functions missing return type annotations
- Runtime code that doesn't trust its own types (null checks on non-nullable, etc.)

SKIP (intentional design decisions):
- OverlayEntry.props is Record<string, unknown> by design (docs/design-principles.md)
- Test files (tests/, *.test.ts) — loose typing accepted
- Remotion framework patterns in src/renderer/

Use the investigation packet as starting points for where to look. Read the
hotspot files. Report what you find as a list of findings, each with:
- Summary (one line)
- File and line numbers
- Evidence (what you observed)
- Suggestion (concrete fix)
- Severity (high/medium/low)

Start with the hotspot files from the packet, then explore freely.
```

## Step 3: Report results

Present the subagent's findings to the user, grouped by severity.
