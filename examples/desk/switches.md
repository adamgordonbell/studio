VIDEO head media/host.mp4 cuts=media/host.cuts
VIDEO screen media/screen/screen-b.mp4

// Camera switches that smear the cut (docs/transitions.md § Whip and zoom), and the head as a picture-in-picture
// over a screen capture: a whip pan to the screen with the head in the corner, then a zoom-blur punch back to the
// head. The screen capture is a stand-in drawn by examples/morph/media/captures/make.sh; it is 12 s long, so the
// screen is on only in the first half.

> captions off
> switch whip
> camera slowZoom amount=0.08 breathe=off

Hey, every September I race my friend Malcolm in a trail race and every year consistently he has beat me.

So last year I **built** an AI running coach.
> [1]: active screen pip=head pos=br

It runs on Kubernetes and K agent and it's been **coaching** me for over a year and my hope was I would finally beat him.
> [1]: active head anim=zoom

I'm Adam Gordon-Bell, I work for Pulumi, I'll be at KubeCon and I'll be talking about this agent, how I built it, and if I finally beat Malcolm at the race.

Come find out, come see me in Salt Lake City and say hi.
