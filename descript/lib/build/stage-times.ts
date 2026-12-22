/**
 * stage-times.ts — how long each stage of a build took, on one line.
 *
 * In: `done(stage)` as each stage ends. Out: `line()`. A stage's time is everything since the one
 * before it ended, so the parts add up to the whole.
 */

export interface StageTimes {
  done: (stage: string) => void;
  /** `mapping 0.1s · matching 6.2s · … (8.0s)` */
  line: () => string;
}

export function stageTimes(now: () => number = () => performance.now()): StageTimes {
  const start = now();
  let last = start;
  const took: [stage: string, ms: number][] = [];
  const s = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  return {
    done(stage) {
      const at = now();
      took.push([stage, at - last]);
      last = at;
    },
    line: () => `${took.map(([stage, ms]) => `${stage} ${s(ms)}`).join(" · ")} (${s(last - start)})`,
  };
}
