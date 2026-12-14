// `motion analyse`: the analysis store's work for a project, in the foreground (docs/architecture.md § The analysis
// store). Compile records what each recording's cut keeps and starts a background worker for the person matte;
// this does the same work now, under the same lock, and says how long it took: for a machine that should not run
// a worker behind the user's back, or to time a re-cut. `--status` only reports. `--worker` is the background worker
// itself (src/tools/analysis-worker.ts startWorker).
import { getOutDir, sharedOutDir } from "../paths";
import { analysisStatus, runAnalysis } from "../tools/analysis-worker";
import { resolveExample } from "./common";
import { ensurePipeline } from "./pipeline";

export function cmdAnalyse(example: string, o: { status?: boolean } = {}): void {
  const projectDir = resolveExample(example);
  const analysisDir = sharedOutDir(projectDir, getOutDir(projectDir), "analysis");
  const report = () => {
    for (const s of analysisStatus(analysisDir))
      console.log(
        `${s.video.padEnd(16)} person matte ${s.doneS.toFixed(1)} of ${s.wantS.toFixed(1)} s` +
          (s.pendingS > 0 ? `, ${s.pendingS.toFixed(1)} s to make` : ", done") +
          `  (${s.store})`,
      );
  };
  if (o.status) {
    report();
    return;
  }
  // the keeps and needs of the script as it is now, without starting a worker: this process is the worker
  const before = process.env.STUDIO_ANALYSIS;
  process.env.STUDIO_ANALYSIS = "off";
  try {
    ensurePipeline(example, { analysis: "background" });
  } finally {
    if (before === undefined) delete process.env.STUDIO_ANALYSIS;
    else process.env.STUDIO_ANALYSIS = before;
  }
  const t0 = Date.now();
  const ms = runAnalysis({ dirs: [analysisDir] });
  console.log(`Analysis: ${(ms / 1000).toFixed(1)} s of footage in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  report();
}
