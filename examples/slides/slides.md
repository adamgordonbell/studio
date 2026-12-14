VIDEO head media/host.mp4 cuts=media/host.cuts
VIDEO deck deck/landscape.md

// The deck as the whole frame, 16:9 (docs/building-a-video.md): one slide per layout, the camera in the slide's
// hole for the whole video (`active deck pip=head pos=region:*`), and each _italic_ phrase the slide's next click.
// Bold phrases only mark a time for a cue (the camera's punch-in); they never click the deck.
//   full    the camera full frame
//   record  a column, the race record building beside it, the slide pushing in (SceneCam, no shots)
//   coach   focus points: SceneCam eases to the phone, the cluster, the agent, then back out; the camera a circle
//   goal    the camera in a <Region id="host"> card, not a <Hole>
//   talk    focus points keyed by step name (`steps:` in the slide)
//   end     full frame again, a line <Over> the camera

> captions off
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
