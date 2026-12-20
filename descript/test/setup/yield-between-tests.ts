/**
 * yield-between-tests.ts — a turn of the event loop before every test (vitest setupFiles).
 *
 * The runner reports each test's progress over RPC and awaits only microtasks between tests,
 * so a file of synchronous tests runs as one long synchronous stretch: the replies queue
 * unread, and after 60 s vitest fails the run with `Timeout calling "onTaskUpdate"` though
 * every test passed (test/tick.ts). Waiting a few milliseconds here lets the replies to the
 * last test's reports arrive and be read; inside a long test, `tick()` keeps each stretch short.
 */
import { beforeEach } from "vitest";

beforeEach(() => new Promise<void>((r) => setTimeout(r, 5)));
