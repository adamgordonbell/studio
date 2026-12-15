VIDEO head media/host.mp4 cuts=media/host.cuts
VIDEO deck deck/portrait.md
FRAME 9:16
OUTPUT 720x1280

// slides.md laid out for 9:16, on its own deck (deck/portrait.md): the same slides, clicks and focus points, with
// the camera in a band under the slide's content and the captions in each slide's captions <Region> (which
// region:* never takes for the camera).
//   full    the camera full frame
//   record  the race record on top, pushing in (SceneCam, no shots); the camera a band under it
//   coach   focus points: the diagram stacked in the top 58%, SceneCam framing the phone, the cluster, the agent
//   goal    the camera in a <Region id="host"> card, not a <Hole>
//   talk    focus points keyed by step name (`steps:` in the slide)
//   end     full frame again, a line <Over> the camera

> captions on
> caption-style subtitle font=50 width=84 combine=500 plate=dark y=74 pos=region:captions
> active deck pip=head pos=region:*
> slide full

Hey, every September I race my friend **Malcolm** in a trail race
> [1]: camera punch amount=0.12 parallax=0

and _every year_ _consistently_ he has _beat me._
> slide record

So last year I built an _AI running coach._ It runs on _Kubernetes_ and _K agent_ and it's been coaching me for _over a year_
> slide coach

and my hope was I would _finally_ beat him.
> slide goal

I'm Adam Gordon-Bell, I work for Pulumi, I'll be at _KubeCon_ and I'll be _talking about this agent,_ how I built it, and _if I finally beat Malcolm_ at the race.
> slide talk

Come find out, come see me in _Salt Lake City_ and say hi.
> slide end
