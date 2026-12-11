---
theme: studio
addons:
  - studio
title: Deck capture fixture
colorSchema: dark
transition: fade
name: plain
clicks: 1
captions: off
---

# One

<Clip :src="'media/' + 'loop.mp4'" loop style="position: absolute; right: 5%; top: 5%; width: 20%; height: 20%" />

<div v-click="1" class="fix-dot" style="position: absolute; left: 10%; top: 60%; width: 8rem; height: 8rem; border-radius: 50%; background: #f7bf2a"></div>

---
name: card
---

<Badge label="two" />

---
hide: true
---

# Never shown

<Other />

---
name: host
clicks: 1
---

<Region id="host" :style="{ position: 'absolute', top: '10%', left: $clicks >= 1 ? '50%' : '5%', width: '40%', height: '60%', borderRadius: '12px', transition: 'left .3s linear' }" />

<Over>
<div style="position: absolute; left: 5%; bottom: 8%; font: 800 3rem Montserrat, sans-serif; color: #fff">Over text</div>
</Over>

---
name: dynamic
---

<component :is="'Other'" />
