# desk

The visual features no other example shows, on the KubeCon promo's desk take: camera punch-ins, whip and zoom
switches, a picture-in-picture, a collage, photo and freeze cards, screenshot callouts, and the overlay panels.
Every script is the whole 33-second take with the same words; only the cues differ.

| Script | What it shows |
|---|---|
| `moves.md` | Flat camera moves: a breathing slow zoom, `jump` and `jump-hold` punch-ins, the named `camera punch` and `camera pullout` as one plane (`parallax=0`), and emoji rewrites in the captions (`[race\|🏃]`) |
| `switches.md` | A `whip` pan to a screen capture with the head as a picture-in-picture (`active screen pip=head pos=br`), then a `zoom` punch back (`anim=zoom`): the radial zoom blur the camera punch shares |
| `cards.md` | A `collage` behind the head, flat and then `look=card`; a `photo-card` from a still with `reveal=depth stage=on` (a small push, `zoom=1.05`: the webcam frame is tight); a freeze card (`photo-card @freeze`) |
| `callouts.md` | A `screenshot` card beside the head with `mark` underline, highlight, circle and box drawn on its word, each placed by `rect=` on the drawn image, and an arrow on the frame |
| `panels.md` | The verbs Remotion draws: `info-card`, a `title` pill, a caption `badge`, a `LIST size=full` with the head in a column beside it, `sequence`, `compare`, a `transition type=dip` over the jump cut, and `confetti`. A render of it goes to Remotion |

`studio.yaml` gives every script's camera a look and a light teeth pass at render (`effects: head: grade: … teeth:
…`, [docs/effects.md](../../docs/effects.md)); the take was already whitened 0.6 upstream.

A script for the camera moves with depth (`camera push`, `punch`, `vertigo`, `arc` with `parallax=`) and the punch's
radial zoom blur is to come with office footage that can give a clean plate of the room; this take cannot.

The footage (`media/host.mp4`) is the take from `examples/kubecon-promo`: the same file in DVC under a second
pointer, with its cut, word timings and face positions. The screen capture (`media/screen/screen-b.mp4`) is
`examples/morph`'s stand-in, also a second pointer. The pictures are small files in git: the collage cards, the
terminal screenshot and the caption badge are drawn by the `make.sh` beside them, and the photo card's photo is a
frame of the take (`media/cards/make.sh`).

```sh
dvc pull -R examples/desk
cd examples/desk
../../bin/studio --dev render moves         # out/moves.mp4
../../bin/studio --dev render switches      # out/switches.mp4
../../bin/studio --dev render cards         # out/cards.mp4
../../bin/studio --dev render callouts      # out/callouts.mp4
../../bin/studio --dev render panels        # out/panels.mp4 (Remotion)
```
