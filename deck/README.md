# Deck runtime

The one Slidev install every Motion Script deck builds with, the add-on those decks use, and the built-in theme. Nothing here is run directly: `src/deck/` builds and captures decks with it.

| Path | What it is |
|------|------------|
| `package.json`, `package-lock.json` | The install: pinned versions of Slidev and Vue, plus the two packages below as `file:` dependencies |
| `addon/` | `slidev-addon-studio`. A deck names it in its headmatter: `addons: [studio]` |
| `themes/default/` | `slidev-theme-studio`, the neutral theme. A deck uses it with `theme: studio` |

## Install

`just setup` installs it (`cd deck && npm install` does just this one). A deck compile without it stops with "deck runtime not installed". A checkout the `studio` launcher makes for a pinned project installs its own.

## How a deck uses it

A deck folder is only source: slides, components, CSS. Slidev resolves its theme, add-ons and Vue from the deck's own `node_modules`, so a deck that has none gets a link to `deck/node_modules` here (`src/deck/runtime.ts`). A deck with a real `node_modules` of its own is left alone.

A deck whose theme lives outside this repo (the project's own, or one under `STUDIO_THEMES_DIR`) gets a composed `node_modules` in the cache instead: a link to every package of this install, and a copy of the theme.

## The add-on

- `components/`: `Region` (a hole in the slide that a video plays into), `Hole` (where the slide wants the camera), `Over` (what draws on top of those videos), `Clip`, `Stage`, and slide versions of renderer components (`TitleCard`, `SectionIntro`, `ListPanel`, `Gauge`).
- `global-top.vue`: the camera's hole, kept on screen across slide changes so it morphs from one slide's `Hole` to the next.
- `composables/`: `useStep` (named clicks), a spring that matches the renderer's, and text fitting.
- `setup/root.ts`: exposes Slidev's navigation to the capture, and makes a slide's `transition` play when the slide arrives.
- `vite.config.ts`: writes each slide's import graph into the build (`studio-deps.json`), which is how an edit re-captures only the slides it touched.

## The theme

`themes/default/` is a theme folder like any other: `styles/` is the deck's CSS, and `public/` holds the logo, sound effects and fonts a project sees as `brand/`. Its assets are a placeholder mark, synthesised sounds and Inter; [themes/default/LICENSE.md](themes/default/LICENSE.md) lists each. A brand's theme does not go here.

## Read

- [docs/deck-spec.md](../docs/deck-spec.md): decks as word-anchored tracks, capture, the over pass, caching
- [docs/themes.md](../docs/themes.md): what a theme folder is and where one is looked for
- [docs/building-a-video.md](../docs/building-a-video.md): the deck as the frame, worked through
