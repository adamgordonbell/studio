# Renderer tools

Checks that hold the native renderer to Remotion and to itself. You run them by hand, apart from `renderer-check.sh`,
which the pre-commit hooks run. The TypeScript ones run with `npx tsx` from the repository root.

| Tool | What it does |
|------|--------------|
| `renderer-check.sh` | A cargo command in `renderer/` with the pinned toolchain (`fmt --check`, `test`); skipped without one |
| `native-parity.ts`, `native-parity-compare.py` | Compare the native renderer with Remotion on sample frames of every real project's locked compositions ([docs/native-renderer-parity.md](../../docs/native-renderer-parity.md)) |
| `compositor-eval.ts`, `compositor-eval-plan.json` | Check the draw list against Remotion on frames of real compositions, variant by variant |
| `compositor-validate.py` | Composite a draw list's frames the slow, obvious way and compare with a Remotion render (`compositor-eval.ts` calls it) |
| `compositor-inventory.ts`, `compositor-coverage.json` | What the real compositions use, for [docs/native-renderer-coverage.md](../../docs/native-renderer-coverage.md) |
| `native-range-test.sh` | `render --range` and `--changed` with the native engine, end to end on a real project: splices held to a full render frame by frame |

`native-parity.ts` reads `STUDIO_PROJECTS_DIR` and `STUDIO_PARITY_DIR`. `compositor-eval.ts` takes `--projects`,
`--out` and `--parity`. Their defaults are paths on one machine, so set them for yours.

Benchmarks of the preview and renders, including what actually reached the screen, are in `scripts/` (`just bench`,
`scripts/glass/`).
