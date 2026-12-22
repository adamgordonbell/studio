/** The worker thread of fst-save-check.ts. */
import { parentPort } from "node:worker_threads";
import { checker } from "./fst-save-checker.js";
import type { CheckRequest } from "./fst-save-check.js";

const answer = checker();
parentPort?.on("message", (m: CheckRequest) => {
  const reply = answer(m);
  if (reply) parentPort?.postMessage(reply);
});
