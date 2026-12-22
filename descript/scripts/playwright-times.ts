/** playwright-times.ts — the browser specs' durations into the history (scripts/test-times-record.ts). */
import type { FullConfig, Reporter, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import path from "node:path";
import fs from "node:fs";
import { ROOT, RunRecord } from "./test-times-record";

export default class PlaywrightTimes implements Reporter {
  private run = new RunRecord();
  private whole = false;

  onBegin(_config: FullConfig, suite: Suite): void {
    this.run = new RunRecord();
    // the whole tier: every spec but the live one, which has a config of its own
    const specs = fs.readdirSync(path.join(ROOT, "test")).filter((f) => f.endsWith(".spec.ts") && !f.includes("live"));
    this.whole = new Set(suite.allTests().map((t) => t.location.file)).size === specs.length;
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
