VIDEO head media/host.mp4 cuts=media/host.cuts

// Flat camera moves and punch-ins (docs/msm-spec.md § Camera), with captions on and emoji rewrites ([spoken|shown]).
// A breathing slow zoom, the named punch and pullout as one plane (parallax=0: no person matte, no room plate), a
// quick jump punch-in and a held one. The moves with depth need a clean plate this take cannot give (README).

> captions on
> caption-style clean y=84
> camera slowZoom amount=0.08 period=6

Hey, every September I race my friend Malcolm in a trail [race|🏃] and every year consistently he has beat me.

So last year I built an AI running [coach.|🤖]
> [1]: jump amount=0.12

It runs on **Kubernetes** and K agent and it's been coaching me for over a year and my hope was I would **finally** beat him.
> [1]: camera punch parallax=0 amount=0.25
> [2]: camera pullout parallax=0 over=1

I'm Adam Gordon-Bell, I work for Pulumi, I'll be at **KubeCon** and I'll be talking about this agent, how I built it, and if I finally beat Malcolm at the [race.|🏁]
> camera static
> [1]: jump-hold amount=0.15 dur=1.4

Come find out, come see me in Salt Lake City and say [hi.|👋]
> camera static zoom=1.15 origin="50% 35%"
