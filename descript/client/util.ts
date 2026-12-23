// client/util.ts — pure, DOM-free formatters + the sorted-array range search.
// The leaf helper module. Like peaks.ts, widgets may
// import it directly, so these no longer ride through each widget's deps object — main.ts
// AND the fold/source-lane/transport/problems/edits modules import them from here. Bodies
// are the verbatim main.ts functions; only number/array param annotations were added to
// satisfy the strict tsconfig program (client/tsconfig.check.json), which this file joins.

import type { KeptSegment, ViewSegment } from "../lib/fst/types.js";

/** Text for innerHTML, in an element or a quoted attribute. */
export function escapeHtml(s: string): string { return s.replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"} as Record<string,string>)[c]); }
/** m:ss.dd time formatter (was main.ts fmt). Seconds that round up to 60 carry, as in
 *  lib/utils.ts formatTimeHundredths; this leaf imports only types, so it keeps its own. */
export function fmt(s: number){s=Math.max(0,s);const m=Math.floor(s/60),x=(s-m*60).toFixed(2);return Number(x)>=60?(m+1)+":00.00":m+":"+x.padStart(5,"0");}
/** m:ss ruler-label formatter, no decimals (was main.ts fmtR) */
export function fmtR(s: number){s=Math.max(0,Math.round(s));const m=Math.floor(s/60),x=s-m*60;return m+":"+(x<10?"0":"")+x;}
/** ruler tick step chooser — smallest "nice" step ≥ x seconds (was main.ts niceStep) */
export function niceStep(x: number){ const steps=[1,2,5,10,15,30,60,120,300,600,900,1800,3600]; for(const s of steps) if(s>=x) return s; return 3600; }
/** compact m'ss" / s"s duration formatter — the collapsed-skip label (was main.ts fmtDur) */
export function fmtDur(s: number){s=Math.round(s);const m=Math.floor(s/60),x=s-m*60;return m?(m+"m"+(x<10?"0":"")+x+"s"):(x+"s");}
/** History "when" column: LOCAL wall-clock for ISO timestamps — HH:MM today, MM-DD HH:MM
 *  older. Date-only strings (ignore rows) stay as MM-DD unparsed — new Date("YYYY-MM-DD")
 *  is UTC midnight, which would render as the previous local evening. */
export function fmtWhen(at: string | null | undefined, now: Date = new Date()): string {
  if(!at) return "–";
  const s=String(at);
  if(s.length<=10) return s.slice(5,10);
  const d=new Date(s);
  if(isNaN(d.getTime())) return s.slice(11,16);
  const p=(n: number)=>String(n).padStart(2,"0");
  const hm=p(d.getHours())+":"+p(d.getMinutes());
  return d.toDateString()===now.toDateString()?hm:p(d.getMonth()+1)+"-"+p(d.getDate())+" "+hm;
}
/** The fields of a view segment srcToCompAt walks. */
export type SrcCompSeg = Pick<KeptSegment, "type" | "sourceId" | "sourceStart" | "sourceEnd" | "outStart" | "outEnd"> | { type: Exclude<ViewSegment["type"], "kept"> };
/** Map a SOURCE time on ref `id` to comp time against a derived seg list: exact when the
 *  point is kept; when it falls in removed material, the splice where the last kept material
 *  BEFORE it ends; null = nothing of this ref before t is in the comp. The ONE splice rule —
 *  transport.srcToComp (source-lane follow clicks) and the edits controller's ⌘Z re-arm diff
 *  both call it, so they can never disagree. */
export function srcToCompAt(segs: SrcCompSeg[], ref: string | null | undefined, t: number): number | null {
  const id=ref||""; let best: number|null=null, bestEnd=-1;
  for(const s of segs){
    if(s.type!=="kept"||s.sourceId!==id) continue;
    if(t>=s.sourceStart-1e-6&&t<=s.sourceEnd+1e-6) return s.outStart+(t-s.sourceStart);
    if(s.sourceEnd<=t&&s.sourceEnd>bestEnd){ bestEnd=s.sourceEnd; best=s.outEnd; } }
  return best;
}
/** [lo,hi) indices of words in arr with start-time in [a,b); arr is sorted by t (was main.ts rangeIn) */
export function rangeIn(arr: readonly {t: number}[],a: number,b: number): number[]{ let L=0,R=arr.length; while(L<R){const m=(L+R)>>1; if(arr[m].t<a)L=m+1;else R=m;} const lo=L; R=arr.length; while(L<R){const m=(L+R)>>1; if(arr[m].t<b)L=m+1;else R=m;} return [lo,L]; }
/** Boot timeline: a `fst:<name>` performance mark, set once per page (the first doc fetch,
 *  first draw, first lint). Later calls are no-ops, so post-edit refreshes don't grow the
 *  entry buffer. Read with `performance.getEntriesByType("mark")`; scripts/fst-boot-timing.cjs
 *  prints the timeline. */
export function bootMark(name: string): void {
  try{ const n="fst:"+name; if(performance.getEntriesByName(n,"mark").length===0) performance.mark(n); }catch(_){ /* no performance API */ }
}
/** The `&ref=<id>` of a request for one recording's audio; nothing for the main sequence. */
export function refParam(ref: string | null | undefined): string { return ref ? "&ref=" + ref : ""; }
