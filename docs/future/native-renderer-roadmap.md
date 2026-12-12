# Native renderer: what comes next

> **Status: plan.** The native renderer (`motion render --engine=native`, `renderer/`) has replaced Remotion as the default engine. This page lists what is planned on top of it, in rough order. Nothing here is built unless it says so.

The renderer draws a per-frame **draw list** made by `evaluate()` (`src/compositor/`). Each item below is either:
- a new **analysis sidecar**: computed once per recording, cached by content hash, and never re-run unless the recording changes; or
- a new **op or effect** in the draw list: drawn at composite time, so it shows in the preview and re-renders only the chunks it touches.

Nothing is baked into proxies or re-encoded.

## In progress

- **Native preview** (`motion preview --engine=native`).
  - A native window drawn by the same renderer.
  - Real-time playback with audio as the clock, scrubbing, and frame stepping.
  - Frame number and timecode readout, with a key to copy them.
  - Frame comments saved for agents.
  - Hot reload on script changes.
  - A **review render** with the frame number and timecode burned in, for giving feedback away from the machine.
- **Configurable effects** per recording, in project config:
  - **Grade:** exposure, contrast, saturation, temperature, tint, lift/gamma/gain, and `.cube` LUTs.
  - **Teeth whitening:** masked by the inner-lip outline from face landmarks.
- **Project-declared fonts.** Fonts are named as files and hashed in the lock. A colour emoji fallback is bundled, so renders match on every machine with no system fonts.

## Next: layers extracted from the video

- **Person matte:** Apple Vision person segmentation, stored as a greyscale video sidecar.
  - It replaces today's baked VP9-alpha cutout.
  - It's applied as a soft mask in the renderer, so the cutout follows PiPs, zooms and moves.
- **Object mattes:** Segment Anything (SAM 3) from a text prompt ("microphone", "laptop"), tracked through the shot.
- **Face track:** a smoothed head box and landmarks. It drives text anchoring, framing and the whitening mask.
- **Occluder lists on layers.** Any layer can sit behind named mattes, e.g. `behind: [person, mic]`.

## Then: editorial type

- **Text blocks timed to words,** placed above, behind or below the speaker and anchored to the face track.
- **Lines fitted to a column,** with per-glyph entrances (wipe, blur, stretch) drawn natively with Skia.

## Later

- **HTML/GSAP graphic kits** with `seek(t)`, captured once to alpha video and cached.
- **Generative asset steps** (images, B-roll), cached by prompt.
- **Export to DaVinci Resolve** for finishing.
- **3D text tracked onto surfaces** in the scene.
- **Speed:**
  - VideoToolbox encode
  - HEVC 10-bit or half-size 8-bit preview proxies, so every source decodes in hardware
  - Apple Silicon numbers
- **Retire the Remotion engine** and the components no project uses.

## Not planned

- **Depth maps.** Extracted layers cover the behind/in-front cases.
- **Reproducing Chrome's sub-pixel snapping.** Native positions are fractional on purpose; see [native-renderer-parity.md](../native-renderer-parity.md).
