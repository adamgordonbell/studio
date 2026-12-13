VIDEO host.mp4 cuts=host.cuts
OUTPUT 4k

// kubecon-type.md with sound effects under its graphics (docs/sfx.md): the punch-in carries sfx=auto, which gives
// it its default hit while the project leaves sfx off. The type blocks stay silent: text coming in makes no sound
// unless its own block says sfx=auto (a whoosh into the block, a pop on its big line, ticks on later lines) or
// sfx=<name>. `sfx: auto` in studio.yaml would turn the defaults on for every script of the project.

> captions off
> camera slowZoom amount=0.15 breathe=off

Hey, **every September I race my friend Malcolm** in a trail race and every year consistently he has beat me.
> [1]: type "EVERY SEPTEMBER / I RACE / MY FRIEND MALCOLM" style=front pad=-0.1,0.4

So **last year I built an AI running coach.**
> [1]: type "LAST YEAR I BUILT / *AN AI RUNNING COACH*" style=front pad=-0.1,0.4

It **runs on Kubernetes and K agent** and it's been coaching me for over a year and my hope was I would finally beat him.
> [1]: type "RUNS ON / KUBERNETES / AND K AGENT" style=front pad=0,0.4

**I'm** Adam Gordon-Bell, I work for Pulumi, I'll be at KubeCon and I'll be talking about this agent, how I built it, and **if I finally beat Malcolm** at the race. **Come** find out, come see me in Salt Lake City and say hi.
> [1]: camera static
> [2]: type "IF I FINALLY / BEAT MALCOLM" style=front pad=-0.1,0.5
> [3]: camera static zoom=1.15 origin="50% 35%" pad=-0.03 sfx=auto
