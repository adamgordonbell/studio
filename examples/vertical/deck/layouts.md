---
theme: studio
addons:
  - studio
title: Vertical layouts (9:16)
colorSchema: dark
aspectRatio: 9/16
canvasWidth: 552
transition: fade
holeMorph: 0.6
holeAnim: scale
name: home
clicks: 0
---

<!-- The deck for ../layouts.md: every 9:16 layout on the KubeCon desk take. Canvas 552 × 981.
     Every slide has a captions <Region> as well as its camera <Hole>: `pos=region:*` in the script takes the hole,
     never the captions box, and `caption-style … pos=region:captions` puts the captions where each slide says. -->

<Hole class="v-full" />
<Region id="captions" class="v-cap-low" />

---
name: stack
clicks: 3
---

<!-- 2, the stack: the race record on top, the camera in the band under it, the captions on the seam between. -->
<Hole class="v-stack" />
<Region id="captions" class="v-cap-seam" />
<div class="v-night" />
<div class="st">
  <div class="v-k st-k">every september · the trail race</div>
  <div class="st-vs"><span class="m">MALCOLM</span><span class="v">vs</span><span class="a">ADAM</span></div>
  <div class="st-rows">
    <Show :from="1"><div class="st-row"><span class="y">YEAR 1</span><span class="w">Malcolm</span></div></Show>
    <Show :from="2"><div class="st-row"><span class="y">YEAR 2</span><span class="w">Malcolm</span></div></Show>
    <Show :from="3"><div class="st-row"><span class="y">YEAR 3</span><span class="w">Malcolm</span></div></Show>
  </div>
</div>

<style>
.st { position: absolute; left: 6%; top: 9%; width: 88%; height: 27%; font-family: Inter, sans-serif; }
.st-k { color: #8ea3c4; margin-bottom: 10px; }
.st-vs { display: flex; align-items: baseline; gap: 12px; font-weight: 700; font-size: 44px; line-height: 1; margin-bottom: 18px; }
.st-vs .m { color: #fb923c; } .st-vs .v { font-size: 22px; color: #64748b; } .st-vs .a { color: #f1f5f9; }
.st-rows { display: flex; flex-direction: column; gap: 8px; }
.st-row { display: flex; justify-content: space-between; align-items: center; background: rgba(30, 41, 59, .85);
  border: 2px solid #334155; border-radius: 12px; padding: 7px 14px; font-size: 20px; font-weight: 700; color: #e2e8f0; }
.st-row .y { color: #94a3b8; font-size: 16px; letter-spacing: .12em; }
.st-row .w { color: #fb923c; }
</style>

---
name: coach
clicks: 3
---

<!-- 3, a full-screen slide: no camera hole, so the camera is off screen and `region:*` has nothing to take. One
     build per italic phrase, and the whole slide pushes in across its clicks (a CSS animation from the slide's
     start, on the capture's virtual clock). -->
<div class="v-night" />
<div class="co-move" :class="{ run: $nav.currentPage === $page }">
  <div class="v-k co-k">last year</div>
  <div class="co-t">I built an<br><Show :from="1"><span>AI running coach</span></Show></div>
  <div class="co-phone-at"><Show :from="1">
    <div class="co-phone">
      <div class="co-ph">COACH · this week</div>
      <div class="co-r">Tue <b>8 km easy</b></div>
      <div class="co-r">Thu <b>hill repeats 6×2'</b></div>
      <div class="co-r">Sat <b>long trail 24 km</b></div>
    </div>
  </Show></div>
  <div class="co-stack">
    <Show :from="2"><div class="co-chip k8s">runs on <b>Kubernetes</b></div></Show>
    <Show :from="3"><div class="co-chip ag">agent: <b>kagent</b></div></Show>
  </div>
</div>
<Region id="captions" class="v-cap-low" />

<style>
.co-move { position: absolute; inset: 0; transform-origin: 40% 40%; font-family: Inter, sans-serif; }
.co-move.run { animation: co-push 5.4s cubic-bezier(.25, .1, .4, 1) forwards; }
@keyframes co-push { from { transform: scale(1) translate(0, 0); } to { transform: scale(1.09) translate(-10px, -16px); } }
.co-k { position: absolute; left: 8%; top: 13%; color: #8ea3c4; }
.co-t { position: absolute; left: 8%; top: 16.5%; font-size: 38px; font-weight: 700; line-height: 1.08; color: #f8fafc; }
.co-t span { color: #60a5fa; }
.co-phone-at { position: absolute; left: 8%; top: 31%; width: 58%; }
.co-phone { background: #f8fafc; color: #0f172a; border-radius: 26px; padding: 16px 18px 12px; box-shadow: 0 18px 40px rgba(0, 0, 0, .55); }
.co-ph { font-size: 14px; letter-spacing: .14em; font-weight: 700; color: #16a34a; margin-bottom: 10px; }
.co-r { font-size: 18px; font-weight: 600; color: #64748b; padding: 8px 0; border-top: 1px solid #e2e8f0; }
.co-r b { color: #0f172a; margin-left: 6px; }
.co-stack { position: absolute; left: 30%; top: 56%; width: 64%; display: flex; flex-direction: column; gap: 12px; align-items: flex-end; }
.co-chip { font-size: 23px; font-weight: 600; color: #e2e8f0; background: #1e293b; border: 3px solid #326ce5; border-radius: 16px; padding: 11px 16px; }
.co-chip b { color: #93b4f5; }
.co-chip.ag { border-color: #fb923c; } .co-chip.ag b { color: #fdba74; }
</style>

---
name: corner
clicks: 2
---

<!-- 4, green-screen corner: the person cut out of the room (<Hole cutout>: the camera drawn through its person
     matte only), bottom right, half the frame's height, over the coach's log. -->
<Hole class="v-corner" cutout />
<Region id="captions" class="v-cap-mid" />
<div class="v-paper" />
<div class="cn">
  <div class="v-k cn-k">the coach, every morning</div>
  <div class="cn-msg">Easy 8 km today. Keep it under 150 bpm.</div>
  <Show :from="1"><div class="cn-msg me">Legs feel heavy after Saturday.</div></Show>
  <Show :from="1"><div class="cn-msg">Then swap Thursday's hills for a rest day.</div></Show>
</div>
<Show :from="2">
  <div class="cn-stat"><div class="n">1 year</div><div class="l">of plans,<br>every day</div></div>
</Show>

<style>
.cn { position: absolute; left: 6%; top: 9%; width: 88%; display: flex; flex-direction: column; gap: 10px; font-family: Inter, sans-serif; }
.cn-k { color: #8a7b5e; margin-bottom: 2px; }
.cn-msg { align-self: flex-start; max-width: 82%; background: #ffffff; color: #1f2937; border-radius: 18px 18px 18px 6px;
  padding: 11px 15px; font-size: 19px; font-weight: 600; box-shadow: 0 6px 16px rgba(60, 40, 10, .14); }
.cn-msg.me { align-self: flex-end; background: #2563eb; color: #fff; border-radius: 18px 18px 6px 18px; }
.cn-stat { position: absolute; left: 6%; top: 55%; width: 30%; font-family: Inter, sans-serif; }
.cn-stat .n { font-size: 40px; font-weight: 700; color: #c2410c; line-height: 1; }
.cn-stat .l { font-size: 17px; font-weight: 600; color: #57534e; margin-top: 8px; line-height: 1.25; }
</style>

---
name: breakout
clicks: 1
---

<!-- 5, the partial green screen: a drawn sky fills the top; the camera is a band from 47%, but the hole starts at
     28% and is cut out above 26% of its height (<Hole cutout="26%">), so the head breaks out of the band. -->
<div class="v-sky" />
<Hole class="v-break" cutout="26%" />
<Region id="captions" class="v-cap-top" />
<Show :from="1"><div class="bo-chip">the goal: <b>beat Malcolm</b></div></Show>

<style>
.bo-chip { position: absolute; left: 6%; top: 17%; font-family: Inter, sans-serif; font-size: 21px; font-weight: 600;
  color: #0f172a; background: #fde047; border-radius: 12px; padding: 8px 14px; box-shadow: 0 8px 20px rgba(0, 0, 0, .35); }
.bo-chip b { font-weight: 700; }
</style>

---
name: behind
clicks: 2
---

<!-- 6, behind the head: the camera a band from 45%. A big word, then a card, both <Behind> (over the room, under
     the person) and both placed by the face box Studio gives each click (--face-x/y/w/h, canvas %). The tag is
     <Over>: drawn over the person. Draw order: slide, camera, <Behind>, person, <Over>, captions. -->
<Hole class="v-band" />
<Region id="captions" class="v-cap-top" />
<div class="v-night" />
<div class="v-sky bh-sky" />
<Behind>
  <div class="bh-word" :class="{ off: $clicks >= 2 }"><span v-if="$clicks < 1">ADAM</span><span v-else class="kc">KUBECON</span></div>
  <div class="bh-card" :class="{ on: $clicks >= 2 }">
    <div class="v-k bh-k">a kubecon talk · salt lake city</div>
    <div class="bh-t">An AI running coach on Kubernetes</div>
  </div>
</Behind>
<Over>
  <div class="bh-tag" :class="{ on: $clicks >= 2 }">how the agent works</div>
</Over>

<style>
.bh-sky { filter: brightness(.75) saturate(.8); }
/* the word: its baseline a little above the face box's top, so the hair rises into its middle letters */
.bh-word { position: absolute; left: 0; width: 100%; height: 16%; text-align: center; font-family: Inter, sans-serif;
  top: calc(var(--face-y, 55%) - var(--face-h, 18%) * 0.38 - 16%); text-shadow: 0 6px 22px rgba(0,0,0,.45);
  transition: top .5s cubic-bezier(.3, 0, .2, 1), opacity .3s; display: flex; align-items: flex-end; justify-content: center;
  font-weight: 700; line-height: .8; color: #fb923c; letter-spacing: -.03em; }
.bh-word span { font-size: 150px; }
.bh-word span.kc { font-size: 92px; color: #60a5fa; transform: translateY(-24px); display: inline-block; }
.bh-word.off { opacity: 0; }
/* the card: its bottom edge a little above the face box, so the hair covers its lower middle */
.bh-card { position: absolute; left: 6%; width: 88%; height: 22%; background: #f8fafc; border-radius: 24px;
  top: max(15%, calc(var(--face-y, 55%) - var(--face-h, 18%) * 0.3 - 22%)); padding: 18px 22px; box-sizing: border-box;
  font-family: Inter, sans-serif; color: #0f172a; box-shadow: 0 16px 30px rgba(0, 0, 0, .5);
  opacity: 0; transform: translateY(24px); transition: opacity .35s, transform .5s cubic-bezier(.2, .9, .3, 1.1), top .5s; }
.bh-card.on { opacity: 1; transform: none; }
.bh-k { color: #2563eb; font-size: 13px; margin-bottom: 8px; }
.bh-t { font-size: 27px; font-weight: 700; line-height: 1.1; }
/* over the person: on his chest, below the face box */
.bh-tag { position: absolute; left: 50%; top: calc(var(--face-y, 55%) + var(--face-h, 18%) * 1.25); transform: translate(-50%, 12px);
  font-family: Inter, sans-serif; font-size: 20px; font-weight: 700; color: #0f172a; background: #fde047; border-radius: 12px;
  padding: 8px 14px; opacity: 0; transition: opacity .3s .6s, transform .4s .6s; white-space: nowrap; }
.bh-tag.on { opacity: 1; transform: translate(-50%, 0); }
</style>
