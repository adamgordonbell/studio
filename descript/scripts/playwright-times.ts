/** playwright-times.ts — the browser specs' durations into the history (scripts/test-times-record.ts). */
import type { FullConfig, Reporter, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import { RunRecord } from "./test-times-record";

export default class PlaywrightTimes implements Reporter {
  private run = new RunRecord();
  private whole = false;

  onBegin(_config: FullConfig, suite: Suite): void {
    this.run = new RunRecord();
    // a run of most of the tier is one for the trend: the count is printed beside its time (the
    // audio, twins and doc-cache specs are often left out)
    this.whole = suite.allTests().length >= 60;
  }
  onTestEnd(test: TestCase, result: TestResult): void {
    if (result.status === "skipped") return;
    this.run.add(test.location.file, test.titlePath().slice(3).join(" > "), result.duration, result.status === test.expectedStatus);
  }
  onEnd(): void {
    this.run.save("browser", this.whole);
  }
  printsToStdio(): boolean {
    return false;
  }
}
