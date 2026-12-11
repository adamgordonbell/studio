# Licences for the default theme's assets

Everything here was made for Studio or is under an open licence, so the theme can be copied and changed freely.

| File | Source | Licence |
|---|---|---|
| `public/logo.svg`, `public/logo.png` | Drawn for Studio: a placeholder mark. Replace it with your own. | CC0 1.0 |
| `public/sfx/click.mp3`, `pop.mp3`, `pop-low.mp3`, `whoosh.mp3` | Synthesised with ffmpeg (the commands are below). No recordings or samples. | CC0 1.0 |
| `public/fonts/inter-*.woff2` | Inter, © The Inter Project Authors (https://github.com/rsms/inter) | SIL Open Font License 1.1 (`public/fonts/OFL.txt`) |
| `styles/`, `package.json` | Written for Studio | Same as the Studio repository |

CC0 1.0: https://creativecommons.org/publicdomain/zero/1.0/

## How the sounds were made

```sh
# click: a short noise tick, band-passed, fast decay
ffmpeg -f lavfi -i "anoisesrc=d=0.08:c=white:a=0.9:seed=7" \
  -af "highpass=f=1800,lowpass=f=6500,afade=t=in:d=0.001,afade=t=out:st=0.004:d=0.05:curve=exp,volume=-4dB" \
  -ar 44100 -ac 1 -b:a 96k click.mp3

# pop: a sine falling from 520 Hz to 220 Hz with an exponential tail
ffmpeg -f lavfi -i "aevalsrc='0.8*sin(2*PI*(220*t+(300/18)*(1-exp(-18*t))))*exp(-14*t)':d=0.38:s=44100" \
  -af "afade=t=in:d=0.003,afade=t=out:st=0.3:d=0.08,volume=-3dB" -ac 1 -b:a 128k pop.mp3

# pop-low: the same pop an octave down
ffmpeg -f lavfi -i "aevalsrc='0.8*sin(2*PI*(110*t+(150/18)*(1-exp(-18*t))))*exp(-12*t)':d=0.38:s=44100" \
  -af "afade=t=in:d=0.003,afade=t=out:st=0.3:d=0.08,volume=-3dB" -ac 1 -b:a 128k pop-low.mp3

# whoosh: pink noise, band-passed, swelling and falling
ffmpeg -f lavfi -i "anoisesrc=d=0.5:c=pink:a=0.9:seed=11" \
  -af "highpass=f=500,lowpass=f=3800,afade=t=in:d=0.22:curve=qsin,afade=t=out:st=0.22:d=0.28:curve=qsin,volume=2dB" \
  -ar 44100 -ac 1 -b:a 96k whoosh.mp3
```
