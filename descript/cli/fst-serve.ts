#!/usr/bin/env tsx
/**
 * fst-serve.ts — `descript fst`: the Folded Source Timeline editor over a live project. This file is
 * its command line only; the server is cli/fst/server.ts.
 *
 * Usage:
 *   descript fst [<project>] [--comp <name>] [--port <n>] [--source <wav,wav>] [--labels-dir <dir>]
 *     [--allow-write] [--no-open] [--no-resume] [--no-client-build] [--offline <fixture>] [--state-dir <dir>]
 *     [--no-lint-cache] [--no-return-gate] [--full]
 *
 * With no project it opens the one open last. The port is --port, else $FST_PORT, else 8772.
 *
 * See docs/folded-source-timeline.md.
 */
import { startServer } from "./fst/server.js";

/** The port when neither --port nor FST_PORT says otherwise. */
const DEFAULT_FST_PORT = 8772;

function parse(argv: string[]) {
  const comps: string[] = [];
  const sourceOverride: string[] = [];
  let port = parseInt(process.env.FST_PORT ?? "", 10) || DEFAULT_FST_PORT;
  let input: string | undefined, labelsDir: string | undefined, offline: string | undefined, stateDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--labels-dir" && argv[i + 1]) labelsDir = argv[++i];
    else if (a === "--offline" && argv[i + 1]) offline = argv[++i];
    else if (a === "--state-dir" && argv[i + 1]) stateDir = argv[++i];
    else if (a === "--comp" && argv[i + 1]) comps.push(argv[++i]);
    else if (a === "--source" && argv[i + 1]) sourceOverride.push(argv[++i]);
    else if (a === "--port" && argv[i + 1]) port = parseInt(argv[++i], 10);
    else if (!a.startsWith("--")) input = a;
  }
  return { comps, sourceOverride, port, input, labelsDir, offline, stateDir };
}

const argv = process.argv.slice(2);
const { comps, sourceOverride, ...rest } = parse(argv);
startServer({
  ...rest,
  comp: comps[0],
  sources: sourceOverride.join(",") || undefined,
  allowWrite: argv.includes("--allow-write"),
  open: !argv.includes("--no-open"),
  buildClient: !argv.includes("--no-client-build"),
  resume: !argv.includes("--no-resume"),
  lintCache: !argv.includes("--no-lint-cache"),
  returnGate: !argv.includes("--no-return-gate"),
  fullGate: argv.includes("--full"),
}).catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
