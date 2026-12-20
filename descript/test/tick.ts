/**
 * tick.ts — let the test worker answer vitest between long synchronous steps.
 *
 * A worker reports progress to vitest over RPC (`onTaskUpdate`), and each call fails after 60 s
 * unless its reply has been read. The reply is read only when the worker's event loop reaches
 * its I/O phase, and on the way back to the loop the expired timeout fires first. So a worker
 * that runs synchronously for a minute after a call (easy under full-suite load on the
 * whole-document fixtures) makes vitest report `Timeout calling "onTaskUpdate"`, an unhandled
 * error that fails the run with every test green.
 *
 * `setImmediate` resumes after the I/O phase. Call `tick()` between steps that each take
 * seconds, so no synchronous stretch comes near a minute; test/setup/yield-between-tests.ts
 * does the same between tests.
 */
export const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
