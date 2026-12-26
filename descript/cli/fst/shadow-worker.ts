/** The worker thread of shadow.ts. */
import { parentPort } from "node:worker_threads";
import { shadowAsks, type ShadowAsk } from "./shadow-asks.js";

const answer = shadowAsks();
parentPort?.on("message", (m: ShadowAsk) => {
  const reply = answer(m);
  if (reply) parentPort?.postMessage(reply);
});
