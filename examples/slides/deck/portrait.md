---
theme: studio
addons:
  - studio
title: The deck as the frame (9:16)
colorSchema: dark
aspectRatio: 9/16
canvasWidth: 552
transition: fade
holeMorph: 0.6
holeAnim: scale
name: full
clicks: 0
---

<!-- The deck for ../slides-vertical.md. Canvas 552 × 981. The same video as slides.md, laid out for 9:16: the camera
     a band under the slide's content, the captions in each slide's captions region. -->

<Hole class="por-full" />
<Region id="captions" class="por-cap-low" />

---
name: record
clicks: 3
---

<div class="s-bg" />
<div class="por-top">
  <SceneCam :push="[1.08, 0, -2]" :over="7" origin="50% 30%">
    <div class="por-pad">
      <div class="s-k">every september · the trail race</div>
      <div class="s-t por-vs"><span class="m">MALCOLM</span> <small>vs</small> ADAM</div>
      <Show :from="1"><div class="s-row"><span class="y">YEAR 1</span><span class="w">Malcolm</span></div></Show>
      <Show :from="2"><div class="s-row"><span class="y">YEAR 2</span><span class="w">Malcolm</span></div></Show>
      <Show :from="3"><div class="s-row"><span class="y">YEAR 3</span><span class="w">Malcolm</span></div></Show>
    </div>
  </SceneCam>
</div>
<Hole class="por-band" />
<Region id="captions" class="por-cap-seam" />

---
name: coach
clicks: 4
---

<!-- Focus points in the top 58%: the diagram stacked, SceneCam framing each box into that band. -->
<div class="s-bg" />
<div class="por-diagram">
  <SceneCam :shots="{ 0: null, 1: 'phone', 2: 'cluster', 3: 'agent', 4: null }" :fill="0.75">
    <CoachMap tall />
  </SceneCam>
</div>
<Hole class="por-low" />
<Region id="captions" class="por-cap-seam-low" />

---
name: goal
clicks: 1
---

<div class="s-bg" />
<div class="por-goal">
  <div class="s-k">the plan</div>
  <div class="s-t por-goal-t">finally <Show :from="1"><span>beat Malcolm</span></Show></div>
</div>
<Region id="host" class="por-card" />
<Region id="captions" class="por-cap-low" />

---
name: talk
steps: [intro, kubecon, agent, race]
---

<div class="s-bg" />
<div class="por-top">
  <SceneCam :shots="{ intro: null, kubecon: 'where', agent: 'what', race: 'race' }" :fill="0.6" :max="1.4">
    <div class="por-talk">
      <div class="s-k">a talk</div>
      <div class="s-t por-talk-t" data-focus="what">An AI running coach on Kubernetes</div>
      <div class="por-where" data-focus="where">KubeCon · Salt Lake City</div>
      <div class="por-race" data-focus="race">and did it work? 🏁</div>
    </div>
  </SceneCam>
</div>
<Hole class="por-band" />
<Region id="captions" class="por-cap-seam" />

---
name: end
clicks: 1
---

<Hole class="por-full" />
<Region id="captions" class="por-cap-low" />
<Over><Show :from="1"><div class="por-end">see you in <b>Salt Lake City</b></div></Show></Over>
