/**
 * server.ts — runs the FST editor (Folded Source Timeline) as a process: which backend, which project, the
 * port, the signals and the browser tab. `startServer(options)` does it; importing this file does nothing.
 * The command line is cli/fst-serve.ts's, the server itself cli/fst/app.ts.
 *
 * See docs/folded-source-timeline.md.
 */
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DescriptBackend, LocalBackend, type FstBackend } from "../fst-backend.js";
import { resolveProjectId } from "../shared.js";
import { createApp } from "./app.js";
import { boot, firstThatLoads, type Load } from "./boot.js";
import { watchCode } from "./code-watch.js";
import { readLastOpen } from "./last-open.js";
import { headNumbers, openSession } from "./session.js";
import { watcher } from "./shadow.js";
import { trimAudioCache } from "../../lib/audio-cache-dir.js";
import { expandSourceFiles } from "../../lib/audio/resolve-energy.js";
import { fstStateDir } from "../../lib/fst/state-dir.js";
import { parseProjectId } from "../../lib/transport/transport.js";
import { buildClient } from "../../scripts/build-client.js";
import { EXIT } from "../exit.js";

/** Loopback only: the server edits for whoever can reach it, and every interface includes the Wi-Fi the
 *  laptop joined. Access from elsewhere goes through a proxy or tunnel to 127.0.0.1. */
const LISTEN_HOST = process.env.FST_HOST || "127.0.0.1";

export interface ServeOptions {
  /** the project: an id, a URL, or a part of its name; none = the one open last */
  input?: string;
  /** the composition to open on */
  comp?: string;
  /** local audio files for the first project, separated by commas; none = its own, downloaded */
  sources?: string;
  port: number;
  allowWrite?: boolean;
  /** pages keep edits made with no connection, and send them later (lib/fst/outbox.ts) */
  offlineEdits?: boolean;
  /** open a browser tab on a cold start */
  open?: boolean;
  /** bundle the client from source (else serve client/dist as it is) */
  buildClient?: boolean;
  /** open, and remember, the project and composition of the last run */
  resume?: boolean;
  /** read labels here, not in the project's own folder */
  labelsDir?: string;
  /** serve this saved document, with no Descript behind it */
  offline?: string;
  stateDir?: string;
  /** reuse a lint kept on disk whose every input is unchanged */
  lintCache?: boolean;
  returnGate?: boolean;
  /** the return gate compares even when the log gives no cause to */
  fullGate?: boolean;
  /** watch the edits as commands (cli/fst/shadow.ts) */
  shadow?: boolean;
}

/** descript/ */
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export async function startServer(opts: ServeOptions): Promise<void> {
  const { port, input, comp, allowWrite = false, offline } = opts;
  // An offline run never touches the real state, so it always has a folder of its own.
  if (opts.stateDir) process.env.FST_STATE_DIR = opts.stateDir;
  else if (offline) process.env.FST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fst-state-"));
  if (process.env.FST_STATE_DIR) console.log(`   state dir: ${process.env.FST_STATE_DIR}`);
  const backend: FstBackend = offline ? offlineBackend(offline, input) : new DescriptBackend();
  const labelsDir = opts.labelsDir;
  if (labelsDir) console.log(`   labels dir: ${labelsDir}`);
  const resume = opts.resume !== false && !offline;
  // Before the port is bound, for a page that is opened at once; after it, every request bundles afresh.
  if (opts.buildClient !== false) await buildClient().catch((e: Error) => console.error(`   client bundle build failed: ${e.message}`));
  if (opts.sources) console.log(`   (--source override applies to the initial project only)`);

  console.log(offline ? "1. Loading the offline fixture..." : "1. Authenticating + loading project (live)...");
  const asked = backend instanceof LocalBackend ? backend.projectId : await askedProject(input ?? readLastOpen().projectId);
  const localFiles = expandSourceFiles(opts.sources);
  const numbers = headNumbers();
  const load: Load = (id, on, files) => openSession({ backend, numbers }, id, on, files);
  const last = resume && localFiles.length === 0 ? readLastOpen() : {}; // local files go with the project asked for
  const first = await boot(() => firstThatLoads({ asked, comp, localFiles, last, load, list: () => backend.list(30) }), { port, host: LISTEN_HOST });

  const app = await createApp({
    backend, load, first, allowWrite, port, comp, labelsDir,
    root: ROOT,
    prebuiltClient: opts.buildClient === false,
    remember: resume,
    offlineEdits: opts.offlineEdits,
    lintCache: !offline && opts.lintCache !== false,
    returnGate: opts.returnGate,
    fullGate: opts.fullGate,
    shadow: opts.shadow ? watcher() : null,
    exit: (code) => {
      server.close();
      process.exit(code);
    },
  });
  const server = http.createServer((req, res) => void app.handle(req, res));
  // Node drops a kept connection after 5 s, just as a client that paused reuses it (ECONNRESET). Kept, not
  // turned off: a redraw asks for dozens of tiles.
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000; // node wants it above keepAliveTimeout
  watchCode(ROOT, { client: (file) => app.pages.broadcast("client-changed", { file }), server: app.life.codeChanged });
  console.log("2. Listing recent projects for the picker...");
  await app.picker.refresh(true);
  app.start();
  app.life.serving();
  process.on("SIGINT", () => app.life.stop("stopping"));
  process.on("SIGTERM", () => app.life.stop("stopping"));

  server.listen(port, LISTEN_HOST, () => {
    const u = `http://127.0.0.1:${port}/`;
    const { session } = app.pipeline;
    console.log(`\n   Folded Source Timeline (TS) → ${u}`);
    console.log(`   comp: "${session.shown.name}"  ·  ${app.picker.items().length} projects in picker  ·  Ctrl-C to stop`);
    console.log(
      allowWrite
        ? `   ✎ EDITING ENABLED (--allow-write) — drag clip edges to trim / redact; all edits hit project ${session.projectId}`
        : `   read-only (pass --allow-write to enable inline trim / redact editing)`,
    );
    console.log(`   code changes: apply at the next idle moment, or now with \`curl -X POST ${u}restart\` (never under an in-flight edit)`);
    if (opts.shadow) console.log(`   shadow: each edit is made again as a command on a copy; what came of it is in ${fstStateDir("shadow")}`);
    trimCache();
    if (!isRestart(port) && opts.open !== false) {
      try {
        execSync(`open ${JSON.stringify(u)}`);
      } catch {
        /* no browser here */
      }
    } else console.log(`   (reloaded — keeping the open tab; hit ↻ refresh if it didn't auto-update)`);
  });
}

function offlineBackend(fixture: string, projectId = "offline-fixture"): LocalBackend {
  // Energy is kept by asset guid: a fixture's trimmed track would replace the real one's for every project
  // that plays it. The cache folder is read at import, so it has to come from the environment.
  const shipsAudio = fs.existsSync(path.join(path.dirname(fixture), "audio"));
  if (shipsAudio && !process.env.STUDIO_AUDIO_CACHE) {
    console.error(
      "   --offline: this fixture ships its own audio, so it needs its own audio cache.\n" +
        "   Re-run with STUDIO_AUDIO_CACHE=~/.cache/studio/descript/audio-offline (any dir but the live cache).",
    );
    process.exit(EXIT.error);
  }
  console.log(`   OFFLINE: serving ${fixture} — no Descript calls; commits stay in memory`);
  return new LocalBackend(fixture, projectId);
}

/** The id of the project asked for, "" when there is none to try. Never fatal: `boot` goes on to others, and
 *  tries again when the session is back. */
async function askedProject(input: string | undefined): Promise<string> {
  if (!input) {
    console.error("   no project given and none remembered in .fst-session/last.json — using the most recent project");
    return "";
  }
  const id = parseProjectId(input); // `resolveProjectId` would end the process over one it cannot read
  if (!id) {
    console.error(`   cannot parse a project id from "${input}" — falling back to the picker list`);
    return "";
  }
  try {
    return (await resolveProjectId(id)).projectId;
  } catch (e) {
    console.error(`   authentication failed (${(e as Error).message}) — will retry`);
    return id;
  }
}

/** Once per start: what the open project uses stays warm, so what goes is the last project's. */
function trimCache(): void {
  try {
    const t = trimAudioCache();
    if (t.bytesFreed > 0) console.log(`   audio cache: freed ${(t.bytesFreed / 1e9).toFixed(2)} GB (${t.victims.length} files) → ${(t.bytesAfter / 1e9).toFixed(2)} GB`);
    if (t.capHeldByLiveSet) console.log(`   audio cache: over cap, but everything left is in active use`);
  } catch {
    /* the next start */
  }
}

const BEAT_MS = 3_000;
/** More than a few beats and a restart's gap. */
const RESTART_WINDOW_MS = 12_000;

/** Was a server on this port alive a moment ago? Its tab is then still open. A restart is a new process, so
 *  each one leaves a file that it touches for as long as it runs; this one starts doing so here. */
function isRestart(port: number): boolean {
  const file = path.join(os.tmpdir(), `fst-serve-${port}.alive`);
  const lastBeat = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const beat = (): void => {
    try {
      fs.writeFileSync(file, String(process.pid));
    } catch {
      /* the next restart opens a second tab */
    }
  };
  beat();
  setInterval(beat, BEAT_MS).unref();
  return Date.now() - lastBeat < RESTART_WINDOW_MS;
}
