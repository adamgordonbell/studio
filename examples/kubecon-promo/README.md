# kubecon-promo

A 33-second 4K speaker promo made from one webcam take. It is the smallest whole project: one recording, one
script, no deck.

- `kubecon-promo.md`: the script. A slow zoom in, then a pop back out and a punch-in, each on a word.
- `media/host.mp4`: the take (in DVC; `dvc pull -R examples/kubecon-promo` fetches it). `host.words.json` and `host.faces.json` are its word
  timings and face positions, kept in git so a compile needs no transcription.
- `media/host.cuts`: one dropped range, a pause that held a jump cut.

```sh
cd examples/kubecon-promo
../../bin/studio --dev render      # out/kubecon-promo.mp4
```
