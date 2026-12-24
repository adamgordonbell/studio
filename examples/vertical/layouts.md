VIDEO head media/host.mp4 cuts=media/host.cuts
VIDEO main deck/layouts.md
FRAME 9:16
OUTPUT 720x1280

// Every 9:16 layout on one take, each with a corner label (media/labels, an overlay with dur= that lasts through
// the switch it crosses). The deck's slides 2-6 put the camera in their <Hole>, whichever it is:
// `active main pip=head pos=region:*` (never the captions <Region> each slide also has).
//   1 home: the camera itself full frame (`active head`), a push, a punch-in on "Malcolm"
//   2 stack: the race record on top, the camera under it, the captions on the seam
//   3 a full-screen slide with no camera: a build per italic phrase under a CSS push
//   4 green-screen corner: <Hole cutout>
//   5 partial green screen: <Hole cutout="26%">, the head breaking out of the band
//   6 behind the head: a word, then a card, both <Behind>, placed by --face-x/y/w/h; a tag <Over> the person
//   7 type over a push, held to the jump cut and gone on it (no fade); then a freeze card of the camera's own frame
// Italic phrases click the slide named in their paragraph; bold ones only mark a time for a cue.

> captions on
> caption-style subtitle font=50 width=84 combine=500 plate=dark y=74 pos=region:captions
> active head

**Hey,** every September I race my friend **Malcolm** in a trail race
> [1]: overlay labels/l1.png pos=full dur=4.4 pad=0
> [1]: camera push amount=0.04 parallax=0
> [2]: camera punch amount=0.15 parallax=0

**and** _every year_ _consistently_ he has _beat me._
> [1]: active main pip=head pos=region:*
> [1]: camera static
> [1]: slide stack
> [1]: overlay labels/l2.png pos=full dur=3.45 pad=0

**So** last year I built an _AI running coach._ It runs on _Kubernetes_ and _K agent_
> [1]: slide coach
> [1]: overlay labels/l3.png pos=full dur=4.98 pad=0

**and it's been** _coaching_ me for _over a year_ and
> [1]: slide corner
> [1]: overlay labels/l4.png pos=full dur=3.38 pad=0

**my hope** was I would _finally_ beat him.
> [1]: slide breakout
> [1]: overlay labels/l5.png pos=full dur=3.08 pad=0

**I'm Adam** Gordon-Bell, I work for Pulumi, I'll be at _KubeCon_ and I'll be _talking about this agent,_ how I built it,
> [1]: slide behind
> [1]: overlay labels/l6.png pos=full dur=6.6 pad=0

**and** **if I finally beat Malcolm** at the race.
> [1]: active head
> [1]: camera push amount=0.10 parallax=0 origin="50% 12%"
> [1]: overlay labels/l7.png pos=full dur=4.15 pad=0
> [2]: type "IF I FINALLY / *BEAT MALCOLM*" style=front pad=-0.1 dur=3.58

**Come** find out, **come see me in Salt Lake City** and say hi.
> [1]: camera push amount=0.06 parallax=0 origin="50% 12%"
> [2]: photo-card @freeze "SEE YOU IN / SALT LAKE CITY" big=2 dur=1.75 pad=-0.05
