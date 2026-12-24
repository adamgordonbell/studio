<script setup lang="ts">
// How the coach runs, as four boxes and the arrows between them, each with a focus name for <SceneCam>:
// phone, agent, cluster, plan. `tall` stacks them (a 9:16 slide); otherwise they run left to right.
defineProps<{ tall?: boolean }>()
</script>

<template>
  <div class="cm" :class="{ tall }">
    <div class="cm-box phone" data-focus="phone">
      <div class="cm-k">the app</div>
      <div class="cm-ph">
        <div class="r">Tue <b>8 km easy</b></div>
        <div class="r">Thu <b>hills 6×2'</b></div>
        <div class="r">Sat <b>long 24 km</b></div>
      </div>
    </div>
    <div class="cm-arrow">→</div>
    <div class="cm-box agent" data-focus="agent">
      <div class="cm-k">the agent</div>
      <div class="cm-big">kagent</div>
      <div class="cm-s">reads every run,<br>writes the week</div>
    </div>
    <div class="cm-arrow">→</div>
    <div class="cm-box cluster" data-focus="cluster">
      <div class="cm-k">where it runs</div>
      <div class="cm-pods"><i /><i /><i /><i /><i /><i /></div>
      <div class="cm-s">Kubernetes</div>
    </div>
    <div class="cm-arrow">→</div>
    <div class="cm-box plan" data-focus="plan">
      <div class="cm-k">a year of it</div>
      <div class="cm-cal"><i v-for="n in 52" :key="n" :class="{ hard: n % 4 === 0 }" /></div>
    </div>
  </div>
</template>

<style scoped>
.cm { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; gap: 10px;
  font-family: Inter, sans-serif; color: #e2e8f0; }
.cm.tall { flex-direction: column; gap: 6px; }
.cm-box { background: #111a2e; border: 2px solid #2b3a5c; border-radius: 16px; padding: 12px 14px; width: 190px; }
.cm.tall .cm-box { width: 300px; }
.cm-k { font-size: 12px; letter-spacing: .16em; text-transform: uppercase; color: #8ea3c4; font-weight: 700; margin-bottom: 8px; }
.cm-arrow { font-size: 26px; color: #475569; }
.cm.tall .cm-arrow { transform: rotate(90deg); line-height: 1; }
.cm-ph { background: #f8fafc; color: #0f172a; border-radius: 12px; padding: 6px 10px; }
.cm-ph .r { font-size: 14px; color: #64748b; padding: 4px 0; border-top: 1px solid #e2e8f0; }
.cm-ph .r:first-child { border-top: 0; }
.cm-ph b { color: #0f172a; }
.cm-big { font-size: 32px; font-weight: 700; color: #fdba74; }
.cm-s { font-size: 14px; color: #94a3b8; margin-top: 6px; line-height: 1.3; }
.cm-pods { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
.cm-pods i { display: block; height: 30px; border-radius: 6px; background: #326ce5; }
.cm-cal { display: grid; grid-template-columns: repeat(13, 1fr); gap: 3px; }
.cm-cal i { display: block; height: 12px; border-radius: 2px; background: #1e3a5f; }
.cm-cal i.hard { background: #fb923c; }
</style>
