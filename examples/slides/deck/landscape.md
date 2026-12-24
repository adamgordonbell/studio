---
theme: studio
addons:
  - studio
title: The deck as the frame (16:9)
colorSchema: dark
aspectRatio: 16/9
canvasWidth: 980
transition: fade
holeMorph: 0.6
holeAnim: scale
name: full
clicks: 0
---

<!-- The deck for ../slides.md. Canvas 980 × 551. The deck is the picture for the whole video; the camera plays in
     each slide's hole (`active deck pip=head pos=region:*`), and the hole morphs from one slide's place to the next. -->

<Hole class="lan-full" />

---
name: record
clicks: 3
---

<!-- The camera in a column on the right; the race record builds on the left, one row per italic phrase, under a
     whole-slide push and drift (SceneCam with no shots). -->
<div class="s-bg" />
<div class="lan-left">
  <SceneCam :push="[1.08, 1, -2]" :over="7" origin="20% 30%">
    <div class="lan-pad">
      <div class="s-k">every september · the trail race</div>
      <div class="s-t lan-vs"><span class="m">MALCOLM</span> <small>vs</small> ADAM</div>
      <Show :from="1"><div class="s-row"><span class="y">YEAR 1</span><span class="w">Malcolm</span></div></Show>
      <Show :from="2"><div class="s-row"><span class="y">YEAR 2</span><span class="w">Malcolm</span></div></Show>
      <Show :from="3"><div class="s-row"><span class="y">YEAR 3</span><span class="w">Malcolm</span></div></Show>
    </div>
  </SceneCam>
</div>
<Hole class="lan-col" />

---
name: coach
clicks: 4
---

<!-- Focus points: the diagram fills the slide, the camera is a circle bottom right, and SceneCam eases to the part
     being talked about on each click (data-focus in CoachMap), then back out to the whole of it. -->
<div class="s-bg" />
<SceneCam :shots="{ 0: null, 1: 'phone', 2: 'cluster', 3: 'agent', 4: null }" :view="[0, 0.85]">
  <CoachMap />
</SceneCam>
<Hole class="lan-pip" />

---
name: goal
clicks: 1
---

<!-- The camera in a <Region id="host"> rather than a <Hole>: region:* takes either. -->
<div class="s-bg" />
<Region id="host" class="lan-card" />
<div class="lan-goal">
  <div class="s-k">the plan</div>
  <div class="s-t lan-goal-t">finally<br><Show :from="1"><span>beat Malcolm</span></Show></div>
</div>

---
name: talk
steps: [intro, kubecon, agent, race]
---

<!-- Named steps: SceneCam's shots can be keyed by step name. The talk card, framed piece by piece. -->
<div class="s-bg" />
<Hole class="lan-left-cam" />
<div class="lan-right">
  <SceneCam :shots="{ intro: null, kubecon: 'where', agent: 'what', race: 'race' }" :fill="0.6" :max="1.4">
    <div class="lan-talk">
      <div class="s-k">a talk</div>
      <div class="s-t lan-talk-t" data-focus="what">An AI running coach<br>on Kubernetes</div>
      <div class="lan-where" data-focus="where">KubeCon · Salt Lake City</div>
      <div class="lan-race" data-focus="race">and did it work? 🏁</div>
    </div>
  </SceneCam>
</div>

---
name: end
clicks: 1
---

<Hole class="lan-full" />
<Over><Show :from="1"><div class="lan-end">see you in <b>Salt Lake City</b></div></Show></Over>

