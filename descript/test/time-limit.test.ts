/** lib/time-limit.ts: a command over its limit is stopped, but never inside a save. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { timeLimit } from "../lib/time-limit.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const run = () => {
  const said: string[] = [];
  return { said, limit: timeLimit(1000, { stop: () => said.push("stop"), late: () => said.push("late") }) };
};
const save = (seconds: number) => () => new Promise<void>((ok) => setTimeout(ok, seconds * 1000));

it("stops a command that is not saving", async () => {
  const { said } = run();
  await vi.advanceTimersByTimeAsync(1000);
  expect(said).toEqual(["stop"]);
});

it("never stops a save, or what is written down straight after it", async () => {
  const { said, limit } = run();
  const command = limit.saving(save(60)).then(() => { said.push("recorded"); limit.done(); });
  await vi.advanceTimersByTimeAsync(59_000);
  expect(said).toEqual(["late"]);
  await vi.advanceTimersByTimeAsync(60_000);
  await command;
  expect(said).toEqual(["late", "recorded"]);
});

it("stops a command over its limit once an earlier save of its own is through, saved or refused", async () => {
  for (const end of [save(2), () => save(2)().then(() => { throw new Error("refused"); })]) {
    const { said, limit } = run();
    void limit.saving(end).catch(() => said.push("refused"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(said.at(-1)).toBe("stop");
    expect(said[0]).toBe("late");
  }
});
