# capture: scripted screen recordings

Repeatable product footage for Studio videos: a script drives a real browser through the product, and
the tool records it with a drawn cursor, names the beats, and logs every cursor action so Studio can
zoom like Screen Studio (`shot … zoom=auto`). A re-run of the demo is a re-run of the scripts.

It began as a separate tool for a set of product-launch videos and was folded into Studio; the details
below are what those videos needed.

```
capture/cap <video>/captures/c05-run-fail.ts --run 7     # → <video>/captures/out/c05-run-fail.mp4
CAPTURE_OUT=<dir> capture/cap <script> …                 # anywhere else
```

In a project, `studio cap c05-run-fail --run 7` runs `captures/c05-run-fail.ts` and writes to the project's `media/captures/`.

## A clip script

Scripts live with their video (`<video>/captures/*.ts`, plus a `package.json` with `"type": "module"`)
and import the library as `studio-capture`:

```ts
import { clip, fakeClick, hoverOn, hold } from "studio-capture";

await clip(
  { id: "c10-approve", url: runUrl, profile: "console", supersample: 2, split: true },
  async ({ page }, rec) => {
    rec.mark("preview");                                   // a named beat → c10-approve.preview.mp4
    await hoverOn(page, page.getByText("Changes"));        // eased glide; a resting hover can zoom
    rec.mark("approve");
    await fakeClick(page, page.getByRole("button", { name: "Approve" }));   // press for the camera only
  },
);
```

## What it does

- **Browser:** real Google Chrome (`channel: "chrome"`), new headless: no window, fresh profile each run.
  Dark theme, page zoom 1.25 (a 1536x864 CSS viewport at 1920x1080), so every clip has the same scale.
- **Read-only guard:** every non-GET request is aborted (telemetry is answered locally; a few GitHub
  read-by-POST endpoints are let through). Approve, Merge and Run can't happen from a capture.
  `fakeClick` is a cursor press for the camera; nothing is dispatched.
- **Logged in:** clips are logged out by default (GitHub's marketing header and sign-up box are hidden).
  For a page that needs a session, run `npx tsx capture/login.ts <name> <url>` once (a visible window:
  log in, close it; it keeps `capture/profiles/<name>`) and pass `profile: "<name>"`.
- **Per-site hooks:** `setup: async (ctx) => …` runs on the browser context before the page opens (set a
  site's session cookies from a token, or answer its telemetry with a 204), and `css: "…"` adds styles
  that hide a site's chat button, avatar or banners. Keep these in your project, next to its clips.
- **Recording:** Chrome's screencast (a frame per compositor update), re-timed to a constant 30 fps from
  the frame timestamps. `rec.speed(n)` time-lapses a wait; `rec.mark(name)` names a beat, and
  `split: true` writes `<id>.<mark>.mp4` per beat (a Studio `shot` plays its clip from the start).
- **Camera in the capture:** drawn cursor (headless has none) with eased glides and a click ring;
  `zoomTo` / `zoomOut` zoom the page itself, and eased scrolls.
- **For Studio's zoom=auto:** `supersample: 2` (or `CAP_SUPERSAMPLE=2`) records the same layout at
  3840x2160, and every clip writes `<id>.events.json`: each glide, hover, click and scroll with its time,
  the cursor position and the target's box. Don't also zoom in the capture (`zoomTo`) for these.
- **Terminal clips:** `term.ts`, asciinema → agg (violet theme) → ffmpeg, centred on 1920x1080. Menlo by
  default; `CAPTURE_FONT_DIR` names a folder of fonts and `CAPTURE_FONT_FAMILY` the family to use from it
  (default `Monaspace Neon,Menlo` when the folder is set).

## Zooms (Studio side)

`> [n]: shot captures/c10-approve.preview.mp4 zoom=auto dur=next` plans zooms from the capture's cursor
log at compile time (`src/screen-zoom/`), with Screen Studio's rules: start wide, zoom ~2x in on a click
(or a hover that rests), land just before it, share one zoom between nearby actions and pan between them,
zoom out after ~2 s of no action, at a scroll or when the page changes. A mark clip uses the whole
capture's log on the whole capture's clock, so a zoom running across a mark carries into the next clip.

Overrides go in `<id>.zoom.json` beside the events: `skip`, `wide`, `hold`, explicit `zooms` with a box
and scale, and the timing knobs (the full list is at the top of `src/screen-zoom/plan.ts`). A
`zoom=auto` clip gets a 2160 proxy so it stays sharp at 2x.

Put a click on a word with `sync`: `> [7]: sync 11.2` makes the clip's 11.2 s land on that anchor.
