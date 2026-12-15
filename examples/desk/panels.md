VIDEO head media/host.mp4 cuts=media/host.cuts

// The overlay verbs Remotion draws (docs/msm-spec.md § The other verbs): side info cards, a title pill, a badge in
// the captions, a list panel with the head beside it in a column, a sequence, a compare card, a dip to black over
// the take's one jump cut, and confetti. The native engine has no ops for these, so a render of this script goes to
// Remotion (it says so) and leaves out the native-only effects (studio.yaml's look and teeth).

> captions on
> caption-style clean y=84
> camera slowZoom amount=0.08 breathe=off

Hey, every September I race my friend **Malcolm** in a trail race and every year consistently he has **beat me.**
> [1]: info-card icon=🏃 title="Malcolm" sub="_↻_ every September" pos=right dur=2.6
> [2]: title "Beaten again" icon=cross pos=top dur=1.4

So last year I built **an AI running coach.**
> [1]: info-card icon=🤖 title="An AI running coach" sub="built last year" pos=left dur=2.4

It runs on **Kubernetes** and **K agent** and it's been **coaching me for over a year** and my hope was I would finally beat him.
> [1]: LIST "The coach" size=full side=left style=check
> [1]: list "Kubernetes"
> [2]: list "K agent"
> [3]: list "A year of coaching"

I'm Adam Gordon-Bell, I work for Pulumi, I'll be at **KubeCon** and I'll be **talking about this agent,** **how I built it,** and **if I finally beat Malcolm at the race.**
> [1]: badge badges/k8s.png
> [2]: sequence "The agent"
> [3]: sequence "How I built it" pad=0,0.7
> [4]: compare left="Adam" right="Malcolm"

**Come** find out, come see me in **Salt Lake City** and say **hi.**
> [1]: transition type=dip pad=-0.27 dur=0.5
> [2]: title "Salt Lake City" icon=rocket pos=top dur=0.85
> [3]: confetti
