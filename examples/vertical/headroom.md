VIDEO head media/host-hr.mp4 cuts=media/host.cuts
VIDEO clipped media/host-clipped.mp4 cuts=media/host.cuts
VIDEO main deck/layouts.md
FRAME 9:16
OUTPUT 720x1280

// prep headroom, before and after (docs/headroom.md). Both recordings are made from host.mp4 by
// media/make-headroom.sh: host-clipped.mp4 is the take cropped so the frame's top cuts through the hair, as a close
// webcam does; host-hr.mp4 is `prep headroom` of it, a taller frame with the hair drawn in. In the cut-out layouts the
// clipped take's person matte ends in a flat line across the head; the headroom one has the whole head.
// layouts.md's deck, its corner and breakout slides; the camera goes in the slide's hole (pos=region:*). Each label is an
// overlay with a long dur=: the next slide change ends it.

> captions on
> caption-style subtitle font=50 width=84 combine=500 plate=dark y=74 pos=region:captions
> active main pip=clipped pos=region:*

**Hey,** every September I race my friend Malcolm in a trail race and every year consistently he has beat me.
> [1]: slide corner
> [1]: overlay labels/h1.png pos=full pad=0 dur=30

**So** last year I built an AI running coach. It runs on Kubernetes and K agent
> [1]: slide breakout
> [1]: overlay labels/h1.png pos=full pad=0 dur=30

**and it's been** coaching me for over a year and my hope was I would finally beat him.
> [1]: active main pip=head pos=region:*
> [1]: slide corner
> [1]: overlay labels/h2.png pos=full pad=0 dur=30

**I'm Adam** Gordon-Bell, I work for Pulumi, I'll be at KubeCon and I'll be talking about this agent, how I built it, and if I finally beat Malcolm at the race. Come find out, come see me in Salt Lake City and say hi.
> [1]: slide breakout
> [1]: overlay labels/h2.png pos=full pad=0 dur=30
