---
theme: studio
addons:
  - studio
title: Swapping captures by changing slides
colorSchema: dark
aspectRatio: 16/9
canvasWidth: 980
transition: none
name: blank
---

<!-- Can slide transitions do the "next capture" swaps (fade, push) with the camera held in a corner circle?
     Slides 3-5: the capture embedded with <Clip>. Slides 6-7: Studio shots in two differently named holes. -->

---
name: cam
clicks: 0
---

<Region id="host" style="position:absolute; inset:0" />

---
name: clip-a
clicks: 0
---

<div class="sw-bg"></div>
<Clip src="captures/screen-a.mp4" class="sw-screen" />
<Region id="host" class="sw-cam" />

---
name: clip-b
clicks: 0
transition: fade
---

<div class="sw-bg"></div>
<Clip src="captures/screen-b.mp4" class="sw-screen" />
<Region id="host" class="sw-cam" />

---
name: clip-c
clicks: 0
transition: slide-left
---

<div class="sw-bg"></div>
<Clip src="captures/screen-c.mp4" class="sw-screen" />
<Region id="host" class="sw-cam" />

---
name: shot-a
clicks: 0
transition: fade
---

<div class="sw-bg"></div>
<Region id="screen-a" class="sw-screen" />
<Region id="host" class="sw-cam" />

---
name: shot-b
clicks: 0
transition: fade
---

<div class="sw-bg"></div>
<Region id="screen-b" class="sw-screen" />
<Region id="host" class="sw-cam" />
