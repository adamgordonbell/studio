VIDEO head media/host.mp4 cuts=media/host.cuts

// Pictures cut into layers by the person matte. A collage that builds up behind the head, each picture on the word
// that names it (docs/image-collage.md), flat and then as a tilted card; a photo card from a still, its lines
// between the photo's person and their room, under one 2.5D move (docs/photo-cards.md); and a freeze card, the
// camera's own frame frozen with the lines layered into it. The pictures are drawn by media/collage/make.sh and the
// photo is a frame of the take (media/cards/make.sh). The photo is a tight webcam frame, so its card keeps the push
// small and still (zoom=1.05 drift=0,0): with the default 1.2 push and drift no placement keeps a line behind the
// head readable through the hold.

> captions off
> camera slowZoom amount=0.08 breathe=off

Hey, every September **I race my friend Malcolm in a trail race and every year consistently he has beat me.**
> [1]: collage collage/race collage/finish at="trail/beat" out=fade

So last year I **built an AI running coach.**
> [1]: collage collage/coach look=card at=built pad=0,0.35

It **runs on Kubernetes and K agent** and it's been coaching me for over a year and my hope was I would finally beat him.
> [1]: photo-card cards/desk "RUNS ON / KUBERNETES" big=2 zoom=1.05 drift=0,0 stage=on reveal=depth in=whip out=whip pad=-0.1,0.5

I'm **Adam** Gordon-Bell, I work for Pulumi, I'll be at KubeCon and I'll be talking about this agent, how I built it, and if I finally beat Malcolm at the race.
> [1]: photo-card @freeze "ADAM / GORDON BELL" big=2 at=0.3 dur=2.2 pad=-0.1

Come find out, come see me in Salt Lake City and say hi.
