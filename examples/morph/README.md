# morph

The camera in a hole that the deck moves: each slide (or click) gives the hole a place and a shape, and it glides
from one to the next with the person still in it.

| Script | What it shows |
|---|---|
| `morph.md` | A hole on every slide, moved by the browser's view transitions (`deck/slides.md`) |
| `morph-one.md` | The same looks as clicks on one slide, animated with CSS (`deck/one.md`) |
| `showcase.md` | Every move in one video, with the add-on's `<Hole>`: morphs, out and back in, held over capture swaps, and a move while the slide stays |
| `swap.md` | Captures swapped under a held corner circle: `<Clip>` slides, then shots in named holes |
| `wild.md`, `wild-one.md` | Extreme reshapes (dot, pills, letterbox), by slides and by clicks |

The camera footage (`media/host/head.mp4`) is the take from `examples/kubecon-promo`: the same file in DVC under a
second pointer. The slides only label the move on screen, so they do not depend on what is said. The screen
captures (`media/captures/screen-*.mp4`) are stand-ins drawn by `media/captures/make.sh`.

```sh
dvc pull -R examples/morph
cd examples/morph
../../bin/studio --dev render showcase      # out/showcase.mp4
```
