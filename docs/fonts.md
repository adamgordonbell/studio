# Fonts

A video's text is drawn from font files that the project names, and nothing else. Compile resolves the names to files. The composition records each file with its hash. Both renderers, Remotion and the native one, load exactly those files. Neither falls back to the machine's own fonts, so a project renders the same on a laptop and on a Linux render box, and the lock shows which font file each render used. The code is in `src/fonts.ts`, `src/renderer/font.ts` (Remotion) and `renderer/src/fonts.rs` (native).

## Declaring fonts

`studio.yaml` can have a `fonts:` block. Each key is a family name, the name a theme's `font:` or a component's CSS uses. Its value is one file, a glob (`*` and `?` in the file name, not in a folder), or a list of either. A list item can also be `{ path, weight, style }` to set the weight or style by hand. Otherwise they are read from the file: `OS/2` usWeightClass and the italic bit, for `.ttf`, `.otf` and `.ttc`. A `.woff` or `.woff2` is compressed, so its weight comes from its name (`-Bold`, `-SemiBold`, `-Italic`…) unless it is given. A path is relative to the project root, so `brand/fonts/…` (the brand theme's `public/`) and `media/fonts/…` both work. The value `studio` means Studio's bundled files for that family. A brand's theme folder can hold a `fonts.yaml` with the same block. A family declared in `studio.yaml` replaces the theme's family of the same name, and the theme's replaces Studio's.

```yaml
# studio.yaml
brand: acme
fonts:
  Acme Sans: brand/fonts/AcmeSans-*.otf        # every weight in the folder, read from each file
  Acme Mono:
    - media/fonts/AcmeMono-Regular.woff2
    - { path: media/fonts/AcmeMono-Heavy.woff2, weight: 800 }
  Montserrat: studio                           # the bundled files (the default anyway)
  fallback: [emoji]                            # where a glyph none of the above has is looked for, in order
```

## Fallback

`fallback:` lists the families to search, in order, for a character the text's own font lacks. `emoji` is Studio's bundled colour emoji. A family declared above can be listed too, for example a CJK font kept in the project. The default is `[emoji]`, and `fallback: []` turns it off. A character found nowhere in the chain is drawn as the font's missing-glyph box. The native renderer does exactly that. Chrome has a last-resort lookup that a page cannot turn off, so the chain should cover the text. The renderers no longer ask the system for an emoji face.

## What compile writes

Compile (`src/commands/pipeline.ts`) resolves the declaration and writes the result into the composition, and from there into `lock/<script>.composition.json`:

```json
"fonts": [
  { "family": "Montserrat", "weight": 700, "style": "normal", "path": "studio:Montserrat-Bold.ttf", "sha256": "…" },
  { "family": "Acme Sans", "weight": 400, "style": "normal", "path": "brand/fonts/AcmeSans-Regular.otf", "sha256": "…" }
],
"fontFallback": ["Noto Color Emoji"]
```

A `studio:` path is one of Studio's bundled files (`src/renderer/fonts/`). Any other path is relative to the project, which is also the renderers' public dir. A glob that matches nothing, a missing file, or a fallback that names an undeclared family stops the compile. Because the hashes are in the composition, a font file edited in place changes the lock and the `.built.json` diff. `render --changed` then re-renders the stretches with text in them: captions and the DOM overlays. It does not re-render the video, PiP, shot or deck spans, whose pictures use no font of ours. Slidev decks bring their own fonts through their theme's CSS and are not covered here.

## Defaults

A project with no `fonts:`, and every old-layout example, gets what Studio drew with before this change, now pinned to files. That is Montserrat 400/500/600/700/900 (the captions and most overlays), Inter 600/700 (presets that say `"font": "Inter"`) and JetBrains Mono 600/700/800 (a caption's code tokens, at the caption's weight, 900 taking 800), all bundled under the SIL OFL, with `fallback: [emoji]`. Latin text renders exactly as before. Code tokens used to take the first of JetBrains Mono, SF Mono or Fira Code installed on the machine; they now always get the bundled JetBrains Mono, which differs from before only on a machine that lacked it. Emoji change once, from the machine's emoji font (Apple Color Emoji on a Mac, nothing on a bare Linux box) to the bundled one. A composition from before this change has no `fonts`, and both renderers treat it as the defaults. A draw list from before has no `fonts` in its header, and the native renderer then falls back to its old behaviour: `--fonts <dir>` plus the system's emoji.

## The bundled emoji font

`src/renderer/fonts/DMSerifDisplay-Regular.ttf` is DM Serif Display (SIL OFL 1.1, `OFL-DMSerifDisplay.txt`), from the google/fonts repository (`ofl/dmserifdisplay`), unchanged. Only a tag chip's `font=serif` draws with it ([titles-stats.md](titles-stats.md)); it is not one of a project's families.

`src/renderer/fonts/NotoColorEmoji-sbix.ttf` is Noto Color Emoji (SIL OFL 1.1, `OFL-NotoColorEmoji.txt`), 10.8 MB, renamed Studio Noto Emoji inside as a modified version. `scripts/emoji-font-sbix.py` makes it from a pinned upstream commit, and the same input gives the same bytes. The PNGs are Google's, unchanged, moved from the `CBDT` table into an `sbix` table. The em is also set to the bitmap's width, so an emoji takes 1 em, as Apple Color Emoji's do, instead of upstream's 1.245 em. A caption that was laid out around the system emoji keeps its line breaks. At 1.245 em, the `Pulumi 🤖 Neo` page of `deploy-in-5/short` wrapped onto a fifth line in Chrome. The repacking is needed because each upstream format fails one of the renderers:

| Format | Chrome (Remotion) | Skia on macOS (CoreText) | Skia on Linux (FreeType) |
|---|---|---|---|
| CBDT (`NotoColorEmoji.ttf`, 10.7 MB) | draws | will not load | should draw (not tried) |
| COLRv1 (`Noto-COLRv1.ttf`, 5.0 MB) | draws | loads, draws nothing | should draw (not tried) |
| sbix (this file) | draws | draws | draws (EC2 box, CPU backend) |

The `skia-safe` build for macOS has no FreeType (`FontMgr::custom_empty()` is `None` there), so the native renderer on a Mac reads fonts only through CoreText. CoreText on macOS 14 draws sbix and COLRv0, but not CBDT or COLRv1. Chrome and the native renderer draw emoji from the same bitmaps, so they agree as closely as Latin text does, and a Mac and a Linux render now draw the same emoji.

## Licensing

Studio is open source, and only openly licensed fonts are bundled, each with its licence file beside it. A brand's or a commercial font belongs in the project or its theme folder (`brand/fonts/`, `media/fonts/`), where `fonts:` names it. It never goes in this repository.
