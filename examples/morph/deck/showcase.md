---
theme: studio
addons:
  - studio
title: The deck as the frame, every hole move
colorSchema: dark
aspectRatio: 16/9
canvasWidth: 980
transition: none
holeMorph: 0.6
holeAnim: scale
name: blank
---

<!-- One camera hole for the whole video (the add-on's persistent hole). Each slide's <Hole> says where it goes;
     the hole morphs between them, leaves for a slide with none, and holds still while slides fade or push. -->

---
name: full
clicks: 0
---

<Hole style="left:0; top:0; width:100%; height:100%" />

---
name: split
clicks: 0
---

<div style="position:absolute; inset:0; background:#2f3c4e"></div>
<div class="m-panel" style="left:0; top:0; bottom:0; width:60%">
  <div class="m-h">Split</div>
  <ul class="m-l"><li>The camera takes the right 40%</li><li>The slide keeps the rest</li><li>Square corners</li><li>No ring</li></ul>
</div>
<Hole style="left:60%; top:0; width:40%; height:100%" />

---
name: framed
clicks: 0
---

<div style="position:absolute; inset:0; background:radial-gradient(120% 120% at 55% 35%,#4a3570,#382652 75%)"></div>
<div class="m-panel" style="left:3%; top:22%; width:55%">
  <div class="m-h">Framed</div>
  <ul class="m-l"><li>Rounded corners</li><li>A ring and a shadow</li><li>A third of the width</li></ul>
</div>
<Hole style="left:63%; top:20%; width:32%; height:60%; border-radius:22px; box-shadow:0 0 0 5px #b9a9f5" />

---
name: corner
clicks: 0
---

<div style="position:absolute; inset:0; background:linear-gradient(135deg,#2b2350,#112233)"></div>
<div class="m-panel" style="left:0; top:0; width:80%">
  <div class="m-h">Corner circle</div>
  <ul class="m-l"><li>Bottom right</li><li>The slide has the room</li></ul>
</div>
<Hole style="left:78%; top:61%; width:19%; height:33.8%; border-radius:50%; box-shadow:0 0 0 4px #fff" />

---
name: card
clicks: 0
transition: fade
---

<div style="position:absolute; inset:0; background:radial-gradient(80% 80% at 50% 50%,#3b2a1a,#140f0a); display:flex; align-items:center; justify-content:center">
  <div class="m-h" style="color:#fff; font-size:3.4rem">No camera on this one</div>
</div>

---
name: corner-again
clicks: 0
transition: fade
---

<div style="position:absolute; inset:0; background:linear-gradient(135deg,#2b2350,#112233)"></div>
<div class="m-panel" style="left:0; top:0; width:80%"><div class="m-h">And back</div></div>
<Hole style="left:78%; top:61%; width:19%; height:33.8%; border-radius:50%; box-shadow:0 0 0 4px #fff" />

---
name: clip-a
clicks: 0
---

<div class="sw-bg"></div>
<Clip src="captures/screen-a.mp4" class="sw-screen" />
<Hole class="sw-cam" />

---
name: clip-b
clicks: 0
transition: fade
---

<div class="sw-bg"></div>
<Clip src="captures/screen-b.mp4" class="sw-screen" />
<Hole class="sw-cam" />

---
name: clip-c
clicks: 0
transition: slide-left
---

<div class="sw-bg"></div>
<Clip src="captures/screen-c.mp4" class="sw-screen" />
<Hole class="sw-cam" />

---
name: big-circle
clicks: 0
---

<div style="position:absolute; inset:0; background:radial-gradient(90% 90% at 50% 50%,#26204a,#0c0a16 80%)"></div>
<Hole style="left:22%; top:0.5%; width:56%; height:99%; border-radius:50%; box-shadow:0 0 0 14px #b9a9f5" />

---
name: long-pill
clicks: 0
---

<div style="position:absolute; inset:0; background:radial-gradient(90% 90% at 50% 50%,#26204a,#0c0a16 80%)"></div>
<Hole style="left:3%; top:40%; width:94%; height:20%; border-radius:999px; box-shadow:0 0 0 10px #ff7ab6" />

---
name: tall-pill
clicks: 0
---

<div style="position:absolute; inset:0; background:radial-gradient(90% 90% at 50% 50%,#26204a,#0c0a16 80%)"></div>
<Hole style="left:41%; top:3%; width:18%; height:94%; border-radius:999px; box-shadow:0 0 0 10px #7ee0d0" />

---
name: make-room
clicks: 2
---

<!-- The camera moves while the slide stays: the hole's place depends on the click, and it morphs like a slide
     change. Click 1 brings a callout into the corner and the camera steps out of its way; click 2 puts it back. -->
<div style="position:absolute; inset:0; background:linear-gradient(135deg,#2b2350,#112233)"></div>
<div class="m-panel" style="left:0; top:0; width:62%">
  <div class="m-h">Make room</div>
  <ul class="m-l"><li>The slide stays</li><li>A click brings a callout</li><li>The camera steps out of its way</li><li>The next click puts it back</li></ul>
</div>
<div class="mr-callout" :class="{ on: $clicks === 1 }">a callout lands here</div>
<Hole :style="$clicks === 1
  ? 'left:78%; top:5%; width:19%; height:33.8%; border-radius:50%; box-shadow:0 0 0 4px #fff'
  : 'left:78%; top:61%; width:19%; height:33.8%; border-radius:50%; box-shadow:0 0 0 4px #fff'" />

<style>
.mr-callout { position: absolute; left: 62%; top: 64%; width: 34%; padding: 18px 22px; border-radius: 14px;
  background: #fb923c; color: #1a1205; font: 700 22px/1.3 Inter, sans-serif;
  opacity: 0; transform: translateY(16px); transition: opacity .25s, transform .25s; }
.mr-callout.on { opacity: 1; transform: none; transition: opacity .35s .2s, transform .45s .2s cubic-bezier(.2, .8, .3, 1); }
</style>

