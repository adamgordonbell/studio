---
theme: studio
addons:
  - studio
title: Camera box morphs
colorSchema: dark
aspectRatio: 16/9
canvasWidth: 980
transition: view-transition
name: blank
---

<!-- Every slide has a hole called host with the same view-transition-name, so the browser glides it from one
     slide's box to the next. The deck's first slide plays while the renderer starts up, so it stays empty. -->

---
name: full
clicks: 0
---

<Region id="host" style="position:absolute; inset:0; view-transition-name: host" />

---
name: split
clicks: 0
---

<div style="position:absolute; inset:0; background:#2f3c4e"></div>
<div class="m-panel" style="left:0; top:0; bottom:0; width:60%">
  <div class="m-h">Split</div>
  <ul class="m-l"><li>The camera takes the right 40%</li><li>The slide keeps the rest</li><li>Square corners</li><li>No ring</li></ul>
</div>
<Region id="host" style="position:absolute; top:0; bottom:0; right:0; width:40%; view-transition-name: host" />

---
name: framed
clicks: 0
---

<div style="position:absolute; inset:0; background:radial-gradient(120% 120% at 55% 35%,#4a3570,#382652 75%)"></div>
<div class="m-panel" style="left:3%; top:22%; width:55%">
  <div class="m-h">Framed</div>
  <ul class="m-l"><li>Rounded corners</li><li>A ring and a shadow</li><li>A third of the width</li></ul>
</div>
<Region id="host" style="position:absolute; left:63%; right:5%; top:20%; bottom:20%; border-radius:22px; box-shadow:0 0 0 5px #b9a9f5, 0 16px 40px rgba(0,0,0,.45); view-transition-name: host" />

---
name: corner-circle
clicks: 0
---

<div style="position:absolute; inset:0; background:linear-gradient(135deg,#2b2350,#112233)"></div>
<div class="m-panel" style="left:0; top:0; width:80%">
  <div class="m-h">Corner circle</div>
  <ul class="m-l"><li>Bottom right</li><li>Small, out of the way</li><li>The slide has the room</li></ul>
</div>
<Region id="host" style="position:absolute; right:3%; bottom:5%; width:19%; aspect-ratio:1; border-radius:50%; box-shadow:0 0 0 4px #fff; view-transition-name: host" />

---
name: circle-top-left
clicks: 0
---

<div style="position:absolute; inset:0; background:linear-gradient(160deg,#123a3a,#0e1a2a)"></div>
<Region id="host" style="position:absolute; left:4%; top:7%; width:17%; aspect-ratio:1; border-radius:50%; box-shadow:0 0 0 4px #7ee0d0; view-transition-name: host" />
<div class="m-panel" style="left:0; top:42%; width:80%">
  <div class="m-h">Top left</div>
  <ul class="m-l"><li>The same circle, another corner</li><li>The ring changes colour on the way</li></ul>
</div>

---
name: big-circle
clicks: 0
---

<div style="position:absolute; inset:0; background:radial-gradient(80% 80% at 50% 60%,#3b2a1a,#140f0a)"></div>
<div class="m-panel" style="left:0; right:0; top:3%; text-align:center"><div class="m-h">Big circle</div></div>
<Region id="host" style="position:absolute; left:31%; top:22%; width:38%; aspect-ratio:1; border-radius:50%; box-shadow:0 0 0 6px #f5c542; view-transition-name: host" />

---
name: square
clicks: 0
---

<div style="position:absolute; inset:0; background:#1d1d24"></div>
<Region id="host" style="position:absolute; left:4%; bottom:6%; width:30%; aspect-ratio:1; box-shadow:0 0 0 3px #e6e6e6; view-transition-name: host" />
<div class="m-panel" style="left:40%; top:10%; width:56%">
  <div class="m-h">Square</div>
  <ul class="m-l"><li>The corners go sharp</li><li>The ring thins</li><li>Bottom left</li></ul>
</div>

---
name: rounded-corner
clicks: 0
---

<div style="position:absolute; inset:0; background:linear-gradient(135deg,#2b2350,#112233)"></div>
<div class="m-panel" style="left:0; top:0; width:75%">
  <div class="m-h">Rounded square</div>
  <ul class="m-l"><li>Top right</li><li>Corners at 18%</li></ul>
</div>
<Region id="host" style="position:absolute; right:3%; top:5%; width:22%; aspect-ratio:1; border-radius:18%; box-shadow:0 0 0 4px #b9a9f5; view-transition-name: host" />

---
name: strip
clicks: 0
---

<div style="position:absolute; inset:0; background:#0b0b10"></div>
<div class="m-panel" style="left:0; right:0; top:2%; text-align:center"><div class="m-h">Above</div></div>
<Region id="host" style="position:absolute; left:0; right:0; top:27%; height:46%; view-transition-name: host" />
<div class="m-panel" style="left:0; right:0; bottom:2%; text-align:center"><div class="m-h">Below</div></div>

---
name: fade-left
clicks: 0
---

<div style="position:absolute; inset:0; background:#141b2b"></div>
<Region id="host" style="position:absolute; left:0; top:0; bottom:0; width:68%; view-transition-name: host" />
<Over><div style="position:absolute; left:37%; top:0; bottom:0; width:32%; background:linear-gradient(90deg, rgba(20,27,43,0), #141b2b)"></div></Over>
<div class="m-panel" style="right:0; top:30%; width:42%; text-align:right"><div class="m-h">Fading into<br>the slide</div></div>
