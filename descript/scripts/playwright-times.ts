/** playwright-times.ts — the browser specs' durations into the history (scripts/test-times-record.ts). */
import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import fs from "node:fs";
import path from "node:path";
import { ROOT, RunRecord } from "./test-times-record";

export default class PlaywrightTimes implements Reporter {
  private run = new RunRecord();
  private whole = false;
  /** each spec run, and whether every test in it passed or was skipped on purpose */
  private specs = new Map<string, boolean>();

  onBegin(_config: FullConfig, suite: Suite): void {
    this.run = new RunRecord();
    // a run of most of the tier is one for the trend: the count is printed beside its time (the
    // audio, twins and doc-cache specs are often left out)
    this.whole = suite.allTests().length >= 60;
  }
  onTestEnd(test: TestCase, result: TestResult): void {
    const spec = path.relative(ROOT, test.location.file);
    this.specs.set(spec, (this.specs.get(spec) ?? true) && (result.status === "skipped" ? test.expectedStatus === "skipped" : result.status === test.expectedStatus));
    if (result.status === "skipped") return;
    this.run.add(test.location.file, test.titlePath().slice(3).join(" > "), result.duration, result.status === test.expectedStatus);
  }
  onEnd(result: FullResult): void {
    this.run.save("browser", this.whole);
    // for scripts/test-cached.ts; a run that was stopped says nothing
    const out = process.env.TEST_CACHE_PASSED;
    if (out && (result.status === "passed" || result.status === "failed")) fs.writeFileSync(out, JSON.stringify([...this.specs].filter(([, ok]) => ok).map(([f]) => f)));
  }
  printsToStdio(): boolean {
    return false;
  }
}
