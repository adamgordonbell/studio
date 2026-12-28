#!/usr/bin/env tsx
/**
 * fst-serve.ts — `descript fst`: the Folded Source Timeline editor over a live project. This file is
 * its command line only; the server is cli/fst/server.ts.
 *
 * Usage:
 *   descript fst [<project>] [--comp <name>] [--port <n>] [--source <wav,wav>] [--labels-dir <dir>]
 *     [--allow-write] [--no-open] [--no-resume] [--no-client-build] [--offline <fixture>] [--state-dir <dir>]
 *     [--no-lint-cache] [--no-return-gate] [--full] [--shadow] [--offline-edits]
 *
 * `--shadow` makes each edit again as a command on a copy, and logs where that does not come to the same
 * (cli/fst/shadow.ts); it changes nothing that is saved.
 *
 * `--offline-edits` (with --allow-write): an edit made while this server cannot be reached is kept in the browser
 * and sent when it is back (docs/editor-sync.md). Without it such an edit is taken back.
 *
 * `--source` takes one list, separated by commas. A project given is the one opened; with none it is the one
 * open last. `--no-resume` neither goes by the composition open last nor notes what it opened. The port is --port, else $FST_PORT, else 8772.
 *
 * See docs/folded-source-timeline.md.
 */
import { commandFlags, FlagError, GATE_FLAGS, numFlag, orFlagExit } from "./flags.js";
import { startServer } from "./fst/server.js";
import { DEFAULT_FST_PORT } from "../lib/fst/port.js";
import { EXIT } from "./exit.js";

const argv = process.argv.slice(2);
const { positional, options } = commandFlags(
  "fst",
  {
    values: ["comp", "port"], reads: ["labels-dir", "offline"], writes: ["state-dir"], readLists: ["source"],
    booleans: ["allow-write", "no-open", "no-resume", "no-client-build", "no-lint-cache", "shadow", "offline-edits", ...GATE_FLAGS],
  },
  argv,
);

/** What the declaration cannot say: one project, one of each value (a second would replace the first
 *  without a word), a port that is a number. */
const port = orFlagExit(() => {
  if (positional.length > 1) throw new FlagError(`one project at a time (got ${positional.map((p) => `"${p}"`).join(", ")})`);
  if (argv.filter((a) => /^--source(=|$)/.test(a)).length > 1) throw new FlagError("--source is given once, its files separated by commas");
  const rule = { int: true, min: 0, max: 65535 };
  return numFlag(options, "port", rule) ?? numFlag({ FST_PORT: process.env.FST_PORT }, "FST_PORT", rule) ?? DEFAULT_FST_PORT;
});

startServer({
  input: positional[0],
  comp: options.comp,
  sources: options.source,
  port,
  allowWrite: "allow-write" in options,
  open: !("no-open" in options),
  buildClient: !("no-client-build" in options),
  resume: !("no-resume" in options),
  labelsDir: options["labels-dir"],
  offline: options.offline,
  stateDir: options["state-dir"],
  lintCache: !("no-lint-cache" in options),
  returnGate: !("no-return-gate" in options),
  fullGate: "full" in options,
  shadow: "shadow" in options,
  offlineEdits: "offline-edits" in options,
}).catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(EXIT.error);
});
