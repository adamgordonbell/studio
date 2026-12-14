// `motion analyse`: the analysis store's work for a project, in the foreground (docs/architecture.md § The analysis
// store). Compile records what each recording's cut keeps and starts a background worker for the person matte;
// this does the same work now, under the same lock, and says how long it took: for a machine that should not run
// a worker behind the user's back, or to time a re-cut. `--depth` also makes each recording's depth video over its
// cut (src/tools/depth-video.ts; nothing draws it yet, so it is only made when asked). `--status` only reports. `--worker` is the background worker
// itself (src/tools/analysis-worker.ts startWorker).
import { getOutDir, sharedOutDir } from "../paths";
import { analysisStatus, runAnalysis, runDepthAnalysis } from "../tools/analysis-worker";
import { resolveExample } from "./common";
import { ensurePipeline } from "./pipeline";

export function cmdAnalyse(example: string, o: { status?: boolean; depth?: boolean } = {}): void {
  const projectDir = resolveExample(example);
  const analysisDir = sharedOutDir(projectDir, getOutDir(projectDir), "analysis");
  const report = () => {
    for (const s of analysisStatus(analysisDir))
      console.log(
        `${s.video.padEnd(16)} person matte ${s.doneS.toFixed(1)} of ${s.wantS.toFixed(1)} s` +
          (s.pendingS > 0 ? `, ${s.pendingS.toFixed(1)} s to make` : ", done") +
          (s.depth
            ? `; depth video ${s.depth.doneS.toFixed(1)} of ${s.depth.wantS.toFixed(1)} s` +
              (s.depth.doneS < s.depth.wantS ? "" : ", done")
            : "") +
          `  (${s.store})`,
      );
  };
  if (o.status) {
    report();
    return;
  }
  // the keeps and needs of the script as it is now, without starting a worker: this process is the worker
  const before = process.env.STUDIO_ANALYSIS;
  // (beside any choice of helpers: STUDIO_ANALYSIS=separate stays separate)
  process.env.STUDIO_ANALYSIS = before ? `${before},off` : "off";
  try {
    ensurePipeline(example, { analysis: "background" });
  } finally {
    if (before === undefined) delete process.env.STUDIO_ANALYSIS;
    else process.env.STUDIO_ANALYSIS = before;
  }
  const t0 = Date.now();
  const ms = runAnalysis({ dirs: [analysisDir] });
  console.log(`Analysis: ${(ms / 1000).toFixed(1)} s of footage in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (o.depth) {
    const t1 = Date.now();
    const dms = runDepthAnalysis(analysisDir);
    console.log(`Depth video: ${(dms / 1000).toFixed(1)} s of footage in ${((Date.now() - t1) / 1000).toFixed(1)} s`);
  }
  report();
}
