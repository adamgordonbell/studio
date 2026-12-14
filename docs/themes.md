# Themes, brand assets and shared clips

Studio ships one neutral theme, `default`. Any other brand lives outside the Studio repo: in the project, or in a
folder of themes you keep privately. The code is `src/theme-dirs.ts` (finding things) and `src/deck/runtime.ts`
(getting a theme into a deck build).

## What a theme folder is

One folder holds everything a brand needs. Every part is optional.

```
<theme>/
  package.json     a Slidev theme (name `slidev-theme-<x>`); a deck uses it with `theme: <x>`
  styles/          the deck's CSS (Slidev loads styles/index.ts)
  public/          brand assets: logo.png, sfx/*.mp3, fonts/, brand videos. Linked into a project as `brand/`
  shared/          stock clips. Linked into a project as `shared/`
  presets.json     render presets for the script's `> theme <name>` line
  fonts.yaml       the font files the brand's text is drawn in (`fonts:`, as in studio.yaml: docs/fonts.md)
  look.yaml        the colours of photo cards and masked type (`look:`, below)
  fonts/, …        anything else the theme's own files import
```

`presets.json` maps a preset name to the fields it changes. Each one is laid over Studio's base preset, so a preset
lists only what differs:

```json
{
  "acme-head": { "pipShape": "circle", "font": "Inter", "bg": "#101418", "accent": "#7dd3fc" }
}
```

The fields are `Theme` in `src/types/timeline.ts`. A font named here has to be one the project's fonts have:
Montserrat and Inter are bundled, and any other family is declared with its files under `fonts:` in `studio.yaml`
or in the theme's `fonts.yaml` ([fonts.md](fonts.md)). Nothing is taken from the fonts installed on the machine.

## Where Studio looks

A project names its brand in `studio.yaml` (`brand: acme`; `default` when it names none). The brand's theme folder
is the first of these that exists:

1. **The project's own.** The path in `studio.yaml`'s `theme_dir:` (relative to the project, or absolute, or
   `~/…`), else `<project>/theme/`. The folder is the brand's theme whatever it is called.
2. **`$STUDIO_THEMES_DIR/<brand>/`.** A folder of themes, one per brand name. Several folders can be listed,
   separated by `:`.
3. **Studio's built-ins,** `deck/themes/<brand>/`. Only `default` ships.

A brand found nowhere gets the built-in `default`, with a warning.

The three things a theme gives a video resolve like this:

| What                                         | Order                                                                                                                                                                                                                   |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `brand/` (logo, sounds, fonts, brand videos) | a real `brand/` folder in the project; else the brand theme's `public/`; else the built-in default's `public/`                                                                                                          |
| `shared/` (stock clips)                      | a real `shared/` folder in the project; else the brand theme's `shared/`; else `$STUDIO_SHARED_DIR`. Studio ships no stock clips: with neither, there is no `shared/`, and compile warns when the script reaches for it |
| `> theme <name>` preset                      | `<project>/presets.json`; else the brand theme's `presets.json`; else any theme in `$STUDIO_THEMES_DIR` or the built-ins that defines the name; else Studio's own presets (`src/themes.ts`)                             |

`brand/` and `shared/` are symlinks the compile makes, and only for a script that uses them. A real folder of that
name is the project's own and is never touched. A link left by another brand or another Studio checkout is
re-pointed. An unknown preset name is a warning and renders with the base preset.

## Decks

A deck's headmatter names a Slidev theme: `theme: <x>`. Studio looks `<x>` up as a theme folder first, in the same
order as above (the project's own folder answers to its `package.json` name, or to the project's brand). A name
that is no theme folder is left to Slidev, so `theme: default` is still Slidev's stock theme and `theme: seriph`
still works if it is installed.

The built-in theme's Slidev name is **`studio`**, not `default`: Slidev always resolves `default` to its own stock
theme first. So a deck on the neutral theme says `theme: studio`.

How a theme from outside Studio reaches the build:

- A deck with no `node_modules` builds with Studio's one Slidev install (`deck/node_modules`), linked in as the
  deck's `node_modules`. The built-in theme is a `file:` dependency there.
- When a deck in the folder names a theme found outside Studio, the link points instead at a **composed runtime**
  in the cache: `$STUDIO_CACHE/deck-runtimes/<key>/node_modules`. It holds a link to every package of the shared
  install, plus a **copy** of each outside theme as `slidev-theme-<x>`.
- It is a copy, not a link, because the bundler resolves a theme's imports (`@slidev/client/…`,
  `@slidev/theme-default/…`) from the theme's real path. A theme folder outside Studio has no `node_modules`
  above it; the copy does.
- The copy is refreshed whenever the theme's files change. The theme's content is part of the deck's hash
  (`deckRuntimeHash` in `src/deck/runtime.ts`), so editing an outside theme rebuilds and re-captures the decks
  that use it, exactly as editing a built-in one does.

Write a theme's own font and image URLs relative to the CSS file (`url("../public/fonts/x.woff2")`), so the bundler
packs them into the build. A root URL (`/fonts/x.woff2`) is not resolved at build time.

## Using a private theme

```sh
export STUDIO_THEMES_DIR=~/studio-themes     # holds acme/, another-brand/, …
```

```yaml
# studio.yaml
brand: acme
```

Or keep the theme with the project: put it in `<project>/theme/`, or point `theme_dir:` at it.

A project can change just the accent, which captions use for the spoken word in `tiktok` and `subtitle` and for
`*keywords*` in every style ([msm-spec § caption-style](msm-spec.md)):

```yaml
# studio.yaml
brand: acme
accent: "#FFC21A"
```

`studio new <name> --brand acme --deck` scaffolds a deck on the brand's Slidev theme when the brand has one, else
on `studio`.

## Look

The colours of [photo cards](photo-cards.md#the-look-and-the-theme) and [masked type](editorial-type.md#the-look-and-the-theme)
are a theme value, the look: the type's fill, its shadows and glow, a card's ramp, grade and vignette. They are
laid over each other in this order, each setting only what it names:

1. the built-in default theme's `deck/themes/default/look.yaml` (Studio's defaults, which a test holds equal to
   the code's);
2. the brand theme's `look.yaml`, found as above;
3. the project's `studio.yaml`, under `look:`;
4. a cue's own `color=`, `ramp=`, `shadow=`, `contrast=` or `glow=`.

```yaml
# studio.yaml (or a theme's look.yaml)
look:
  photo-card:
    color: "#EFEFF0" # the lines' fill
    ramp: off # or a colour the fill fades to at the baseline
    shadow: "rgba(0,0,0,0.45)"
    grade: { exposure: -0.45, contrast: 1.12, saturation: 0.88 } # also temperature, tint
    vignette: 0.72 # 0-1
  type:
    color: "#FAF8F2" # masked type's fill
    shadow: "rgba(0,0,0,0.5)" # S1, the soft shadow over a bright background
    strong-shadow: "rgba(0,0,0,0.85)" # S1 over a very bright one
    glow: off # navy | auto | #rrggbb: the glow on every type block that chooses no contrast itself
    glow-color: "rgba(11,31,58,0.95)" # the glow's colour when a block asks for it without one
```

An unknown key or a value that is not a colour (or a number in range) stops the compile with the file it is in.
Compile stamps only what differs from the defaults on each card and type block (`src/look.ts`), so a project
without a look renders as before. `look.yaml` is not part of a deck's build, so changing it never re-captures a
deck.

## The built-in default

`deck/themes/default`: dark and light neutral colours, Inter (SIL OFL), a placeholder "Studio" wordmark, and four
synthesised sound effects (`click`, `pop`, `pop-low`, `whoosh`) released under CC0. Its `LICENSE.md` has the
details. Replace the logo by giving the project a real `brand/` folder or a theme of its own.
