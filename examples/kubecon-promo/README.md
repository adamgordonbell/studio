# kubecon-promo

A 33-second 4K speaker promo made from one webcam take. It is the smallest whole project: one recording, no deck,
and three scripts over the same take and cut.

- `kubecon-promo.md`: the promo. A slow zoom in, then a pop back out and a punch-in, each on a word.
- `kubecon-type.md`: the same video with foreground kinetic type (below).
- `kubecon-sfx.md`: `kubecon-type.md` with sound effects under the type and the punch-in: `sfx=auto` on each of
  those cues ([docs/sfx.md](../../docs/sfx.md)).
- `media/host.mp4`: the take (in DVC; `dvc pull -R examples/kubecon-promo` fetches it). `host.words.json` and `host.faces.json` are its word
  timings and face positions, kept in git so a compile needs no transcription.
- `media/host.cuts`: one dropped range, a pause that held a jump cut.

```sh
cd examples/kubecon-promo
../../bin/studio --dev render kubecon-promo     # out/kubecon-promo.mp4
../../bin/studio --dev render kubecon-type      # out/kubecon-type.mp4
../../bin/studio --dev render kubecon-sfx       # out/kubecon-sfx.mp4
```

## Kinetic type: `kubecon-type.md`

The promo's take, cut and camera moves, with four `type … style=front` blocks
([docs/editorial-type.md](../../docs/editorial-type.md)): two or three lines in a band over the chest, each word
landing as it is spoken. Each block sits on a bold range of the words it quotes, which sets how long it holds:

```
So **last year I built an AI running coach.**
> [1]: type "LAST YEAR I BUILT / *AN AI RUNNING COACH*" style=front pad=-0.1,0.4
```

The line in `*stars*` is the big one; the other blocks leave it out, so their middle line (or the second of two)
is big. `pad=-0.1,0.4` starts a block 0.1 s before its first word and holds it 0.4 s past the last; keep the holds
short enough that one block is gone before the next begins. Type is drawn only by the native engine, the default.

## Stat counters, title cards and lower thirds: `kubecon-titles.md`

`../../bin/studio --dev render kubecon-titles` renders the same take with each verb of
[docs/titles-stats.md](../../docs/titles-stats.md) once, on the words it goes with: a chapter card, a `100%` that
counts up beside the head, a `kubectl` line typed in a terminal panel, a "one year later" time jump, a lower third
for the name, two callout tags on "KubeCon" and "talking", and a "Salt Lake City · Nov 2026" stamp.
