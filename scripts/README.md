# scripts

Benchmarks and standalone tools. Other code lives elsewhere: prep is in [`prep/`](../prep/README.md), the helpers
Motion Script calls are in [`src/tools/helpers/`](../src/tools/helpers/README.md), and the renderer's checks are in
[`renderer/tools/`](../renderer/tools/README.md).

| Tool | What it does |
|------|--------------|
| `bench.sh`, `bench-report.mjs` | `just bench`: compile, analysis, preview and render timings on fixed projects ([docs/performance-baselines.md](../docs/performance-baselines.md)) |
| `glass/` | Records the native preview window as it reaches the screen and reports held, skipped and stale frames ([glass/README.md](glass/README.md)); `just bench --only preview-screen` |
| `gen-image`, `key-image` | Deck graphics from Gemini's image model, and a chroma key that works on the green these models actually paint ([docs/generated-images.md](../docs/generated-images.md)) |
| `emoji-font-sbix.py` | Builds `src/renderer/fonts/NotoColorEmoji-sbix.ttf`, the emoji font both renderers can draw ([docs/fonts.md](../docs/fonts.md)). Run once, when the font changes |
