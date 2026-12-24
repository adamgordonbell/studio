# vertical

9:16 layouts on one take: a deck as the frame, the camera in each slide's hole, cut out of the room where a slide
asks, with layers behind the person and over them. The footage is the take from `examples/kubecon-promo`.

| Script | What it shows |
|---|---|
| `layouts.md` | Every 9:16 layout in one video (`deck/layouts.md`): the camera full frame with a push and a punch-in; a stack with the captions on the seam; a full-screen slide with no camera; a green-screen corner (`<Hole cutout>`); the head breaking out of a band (`<Hole cutout="26%">`); a word and a card `<Behind>` the person, placed by the face box (`--face-x/y/w/h`), with a tag `<Over>` them; type over a push that ends on the jump cut with no fade; a freeze card of the camera's own frame (`photo-card @freeze`) |
| `headroom.md` | `prep headroom`, before and after: the same take cropped so the frame cuts through the hair, then given headroom; in the cut-out layouts the first one's matte ends in a flat line, the second has the whole head |

What else `layouts.md` uses:

- **`pos=region:*`.** `active main pip=head pos=region:*` puts the camera in whatever hole the slide has. Every
  slide also has a captions `<Region>`, which `region:*` never takes for the camera.
- **Captions that follow the picture.** `caption-style … pos=region:captions` puts the captions where each slide's
  captions region is (on the seam of the stack, above the band). On the camera alone (`active head`) they go back to
  `y=`.
- **Italic clicks, bold times.** In a paragraph that names a slide, each `_italic_` phrase is the slide's next
  click. A `**bold**` phrase only marks a time for a cue; it never clicks.
- **Labels across a switch.** Each corner label is `overlay labels/lN.png pos=full dur=N`: with `dur=` it lasts its
  length through the camera switch it crosses (a slide change still ends it).
- **A freeze card.** `photo-card @freeze` freezes the camera's own frame and lays the lines behind and in front
  of the person. Its plate (the frame without the person) is filled by Gemini when `GEMINI_API_KEY` is set and
  blurred when it is not, so the lock records whichever this machine made.
- **The person matte comes from the analysis store.** Compile starts it in the background; render makes what it
  draws first. `just motion analyse vertical` makes it now, timed.

The camera footage (`media/host.mp4`) is the take from `examples/kubecon-promo`: the same file in DVC under a second
pointer. The corner labels are drawn by `media/labels/make.sh`. `headroom.md`'s two recordings are not in DVC:
`media/make-headroom.sh` makes them from `host.mp4` (about 10 minutes on an Intel MacBook Pro), and the script is
skipped by `just test-examples` until they are there.

```sh
dvc pull -R examples/vertical
cd examples/vertical
../../bin/studio --dev render layouts       # out/layouts.mp4
media/make-headroom.sh && ../../bin/studio --dev render headroom
```
