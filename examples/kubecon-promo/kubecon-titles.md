VIDEO host.mp4 cuts=host.cuts
OUTPUT 4k

// kubecon-promo.md with stat counters, title cards and lower thirds (docs/titles-stats.md): the same take, cut and
// camera, and each effect of the title family once, on the words it goes with. Stats, tags and the terminal stand
// beside the head; the lower third and the stamp take a bottom corner the head does not reach. Native engine only.

> captions off
> camera slowZoom amount=0.15 breathe=off

**Hey, every September** I race my friend Malcolm in a trail race and **every year consistently he has beat me.**
> [1]: title "Chapter 1: The Rivalry" style=chapter pad=0,1.0
> [2]: stat "100%" label="of races won by Malcolm" pad=-0.2,0.5

So last year I built an AI running coach. It **runs on Kubernetes and K agent** and **it's been coaching me for over a year** and my hope was I would finally beat him.
> [1]: title "$ kubectl apply -f coach-agent.yaml / agent.kagent.dev/coach created" style=terminal pad=-0.4,0.6
> [2]: title "One year later" style=later pad=0,0.3

**I'm Adam Gordon-Bell, I work for Pulumi,** **I'll be at KubeCon and I'll be talking about this agent,** how I built it, and if I finally beat Malcolm at the race. **Come** find out, **come see me in Salt Lake City and say hi.**
> [1]: camera static
> [1]: tag name="Adam Gordon Bell" role="Developer Advocate, Pulumi" pad=-0.1,0.3
> [2]: tag "KubeCon NA 2026 / Talk: an AI coach on Kubernetes"
> [3]: camera static zoom=1.15 origin="50% 35%" pad=-0.03
> [4]: title "Salt Lake City / Nov 2026" style=stamp pad=-0.4,0.4
