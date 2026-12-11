VIDEO host.mp4 cuts=host.cuts
OUTPUT 4k

// KubeCon NA 2026 speaker promo for CNCF (2026-10-14). Source: Descript webcam export, 4K 29.97,
// Coffee Break LUT at 50% + whiten_teeth 0.6 applied upstream. Ask: slow zoom in, pop out on "I'm Adam".
// host.cuts drops 30.163-30.630 s (the pause holding a Descript jump cut), so the punch-in ([2]) and the
// new expression land on "Come". The transcript's "Come" is corrected to 30650 (whisper said 30440, inside the cut).

> captions off
> camera slowZoom amount=0.15 breathe=off

Hey, every September I race my friend Malcolm in a trail race and every year consistently he has beat me. So last year I built an AI running coach. It runs on Kubernetes and K agent and it's been coaching me for over a year and my hope was I would finally beat him.

**I'm** Adam Gordon-Bell, I work for Pulumi, I'll be at KubeCon and I'll be talking about this agent, how I built it, and if I finally beat Malcolm at the race. **Come** find out, come see me in Salt Lake City and say hi.
> [1]: camera static
> [2]: camera static zoom=1.15 origin="50% 35%" pad=-0.03
