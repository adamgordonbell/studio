// client/util.ts — pure, DOM-free formatters + the sorted-array range search.
// The leaf helper module. Like peaks.ts, widgets may
// import it directly, so these no longer ride through each widget's deps object — main.ts
// AND the fold/source-lane/transport/problems/edits modules import them from here. Bodies
// are the verbatim main.ts functions; only number/array param annotations were added to
// satisfy the strict tsconfig program (client/tsconfig.check.json), which this file joins.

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
/** [lo,hi) indices of words in arr with start-time in [a,b); arr is sorted by t (was main.ts rangeIn) */
export function rangeIn(arr: readonly {t: number}[],a: number,b: number): number[]{ let L=0,R=arr.length; while(L<R){const m=(L+R)>>1; if(arr[m].t<a)L=m+1;else R=m;} const lo=L; R=arr.length; while(L<R){const m=(L+R)>>1; if(arr[m].t<b)L=m+1;else R=m;} return [lo,L]; }
/** Boot timeline: a `fst:<name>` performance mark, set once per page (the first doc fetch,
 *  first draw, first lint). Later calls are no-ops, so post-edit refreshes don't grow the
 *  entry buffer. Read with `performance.getEntriesByType("mark")`; scripts/fst-boot-timing.cjs
 *  prints the timeline. */
export function bootMark(name: string): void {
  try{ const n="fst:"+name; if(performance.getEntriesByName(n,"mark").length===0) performance.mark(n); }catch(_){ /* no performance API */ }
}
