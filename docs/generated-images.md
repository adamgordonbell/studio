# Generated images

Two uv scripts for images made with Gemini's image models (Nano Banana), for deck graphics and photo piles. Both
need only `uv`; `gen-image` needs `GEMINI_API_KEY` (the environment, or `~/.config/studio/.env`, where Studio reads
it).

## `scripts/gen-image`

```
scripts/gen-image out.png "A vintage 'Greetings from Denver' postcard, flat front-on view" --aspect 4:3
scripts/gen-image toronto.png "The same postcard style, for TORONTO" --ref denver.png --model gemini-3-pro-image
```

- `--model`: `gemini-3.1-flash-image` (Nano Banana 2, the default), `gemini-3-pro-image` (Pro: better at matching a
  reference), `gemini-2.5-flash-image`, `gemini-3.1-flash-lite-image`.
- `--ref` (repeatable) sends images with the prompt: a style to match, or a photo to take something from. For a set
  that has to match, generate the first, then pass it as `--ref` with Pro.
- `--aspect`: `1:1`, `4:3`, `3:4`, `16:9`, `9:16`…

## `scripts/key-image`

```
scripts/key-image tag-raw.png tag.png
```

A cut-out from a generated image. Ask `gen-image` for the object "on a solid pure green background" (magenta when the
object is green), then key it. The model never paints a true #00FF00: it paints a dull green like (43, 140, 59), and a
key for pure green leaves the background half-opaque, a grey box once it's over video. So `key-image` samples the
background from the image's border, keys by distance to that colour (`--soft`, `--hard`), clears every
background-coloured region touching the border, drops specks, removes the background colour from the edge, and crops
to the content (`--pad`). It prints the background it found and how much is clear and semi-transparent; a keyed file
with no fully clear pixels has not keyed.

Keep the raw file next to the keyed one (`tag-raw.png`), so it can be keyed again.
