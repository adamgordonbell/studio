/**
 * fst-backend.ts — everything fst-serve asks of Descript, behind one interface.
 *
 * fst-serve applies edits in memory and saves them behind (cli/fst/saver.ts). The only parts
 * that touch the network are: load a project, read merge warnings, fetch a track's audio,
 * commit a delta, read the live head, list projects, and keep the session token fresh. They
 * all live here.
 *
 *   DescriptBackend — today's live calls, unchanged.
 *   LocalBackend    — `fst-serve --offline <doc.json.gz>`: serves a saved document, keeps
 *                     commits in memory, reads audio from the local audio cache. Used by the
 *                     offline test suite; it can also fail on purpose (see `inject`).
 *
 * Plan and rationale: docs/fst-offline-plan.md.
 */

import type { CommitNote } from "../lib/commit-note.js";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createBackup } from "../lib/transport/fetch.js";
import { listProjects, fetchLiveHead, editProjectInPlace, StaleBaseError } from "../lib/transport/projects.js";
import { getDescriptJWT, ensureFreshJwt, jwtTimeRemaining } from "../lib/transport/transport.js";
import { downloadMediaAudio } from "../lib/transport/assets.js";
import { fetchCommitLog, serverMergeWarnings, type CommitLog, type MergeWarning } from "../lib/transport/history.js";
import { AUDIO_CACHE_DIR, noteCacheUse } from "../lib/audio-cache-dir.js";
import type { Delta } from "../lib/transport/fst-differ.js";
import type { DescriptDocument, ProjectInfo } from "../lib/types.js";
import { must } from "../lib/maps.js";

export interface LoadedDoc {
  doc: DescriptDocument;
  project: ProjectInfo;
  headRef: string;
  serverIndex: number;
}

export interface PersistArgs {
  projectId: string;
  originalDoc: DescriptDocument;
  editedDoc: DescriptDocument;
  /** the change between the two (lib/transport/fst-differ.ts) */
  delta: Delta;
  headRef: string;
  serverIndex: number;
  /** what the commit says about itself in the project's log (lib/commit-note.ts) */
  note?: CommitNote;
}

export interface Health {
  ok: boolean;
  reason?: string;
}

export interface FstBackend {
  readonly offline: boolean;
  load(projectId: string): Promise<LoadedDoc>;
  mergeWarnings(projectId: string, acks: ReadonlySet<string>): Promise<MergeWarning[]>;
  /** Path to the asset's audio file (cached). */
  audio(projectId: string, assetGuid: string): Promise<string>;
  persist(a: PersistArgs): Promise<{ newHeadRef: string; newServerIndex: number }>;
  /** The head the backend holds now; undefined when it can't tell. */
  liveHead(projectId: string): Promise<string | undefined>;
  list(limit: number): Promise<{ id: string; name: string }[]>;
  /** The project's commit log, unreplayed (the return gate reads it); null when there is none. */
  commitLog(projectId: string): Promise<CommitLog | null>;
  /** Refresh the session if needed and report whether writes can persist. */
  health(): Health;
}

// ─── Live ────────────────────────────────────────────────────────────────────

export class DescriptBackend implements FstBackend {
  readonly offline = false;
  private jwt: string | null = null;

  private token(): string {
    if (!this.jwt) this.jwt = getDescriptJWT();
    try {
      this.jwt = ensureFreshJwt(this.jwt);
    } catch {
      /* can't refresh (Descript app closed) — callers see it via health() or the API error */
    }
    return this.jwt;
  }

  async load(projectId: string): Promise<LoadedDoc> {
    this.jwt = getDescriptJWT(); // fresh token — the viewer can outlive the initial one
    // Edits auto-refresh the JWT only while the Descript app is open, so a short TTL at boot
    // is the warning that editing will soon stall.
    if (jwtTimeRemaining(this.jwt) < 120) {
      console.log("   ⚠ Descript session is low on time — keep the Descript app open so edits can refresh it.");
    }
    return createBackup(this.jwt, projectId, { force: true });
  }

  mergeWarnings(projectId: string, acks: ReadonlySet<string>): Promise<MergeWarning[]> {
    return serverMergeWarnings(this.token(), projectId, acks);
  }

  audio(projectId: string, assetGuid: string): Promise<string> {
    return downloadMediaAudio(this.token(), projectId, assetGuid);
  }

  async persist(a: PersistArgs): Promise<{ newHeadRef: string; newServerIndex: number }> {
    // The Descript session expires in ~4 min; a slow cold operation can outlive it. If it's
    // expired AND can't refresh, fail with an actionable message, not a mid-commit crash.
    let jwt: string;
    try {
      jwt = ensureFreshJwt(this.jwt ?? getDescriptJWT());
      this.jwt = jwt;
    } catch {
      throw new Error("Descript session expired — open the Descript app to refresh it, then retry the edit.");
    }
    return editProjectInPlace(jwt, a);
  }

  async liveHead(projectId: string): Promise<string | undefined> {
    return (await fetchLiveHead(this.token(), projectId)).headRef;
  }

  commitLog(projectId: string): Promise<CommitLog | null> {
    return fetchCommitLog(this.token(), projectId);
  }

  async list(limit: number): Promise<{ id: string; name: string }[]> {
    return (await listProjects(this.jwt ? this.token() : getDescriptJWT(), { limit })).map((p) => ({
      id: p.id,
      name: p.name || "Untitled",
    }));
  }

  health(): Health {
    const jwt = this.token();
    return jwtTimeRemaining(jwt) > 0
      ? { ok: true }
      : { ok: false, reason: "Descript session expired — open the Descript app to re-authenticate, then retry" };
  }
}

// ─── Offline ─────────────────────────────────────────────────────────────────

/** Failures a test can ask the offline backend to produce (POST /test/inject). */
export interface Injection {
  /** Reject the next N persists as a lost race (StaleBaseError), as if someone else committed. */
  rejectPersists?: number;
  /** Fail the next N persists with a plain error (network down, server 500). */
  failPersists?: number;
  /** Hold every persist this long before it lands. 0 clears it, and lets go the one held. */
  persistDelayMs?: number;
  /** Move the head as if the Descript app had saved. */
  moveHead?: boolean;
  /** Put wrong text on a clip in the next N documents to be saved, as an engine bug would. */
  breakSaves?: number;
  /** End the save check's worker, and fail the next N starts of it. */
  failChecks?: number;
}

export class LocalBackend implements FstBackend {
  readonly offline = true;
  private doc: DescriptDocument | null = null;
  private index = 0;
  private head = "local-0";
  private rejectPersists = 0;
  private failPersists = 0;
  private persistDelayMs = 0;
  private breakSaves = 0;
  private failChecks = 0;
  /** no commit log offline: the return gate does not run */
  private readonly log: CommitLog | null = null;
  /** Persists that have landed, for tests that check the request a gesture sent. */
  readonly commits: { at: number; headRef: string; serverIndex: number }[] = [];

  constructor(
    readonly fixturePath: string,
    readonly projectId: string,
    private readonly audioCacheDir: string = AUDIO_CACHE_DIR,
  ) {}

  /** Read the fixture fresh (a reset re-reads it, so nothing an earlier test did survives). */
  private readFixture(): DescriptDocument {
    return JSON.parse(zlib.gunzipSync(fs.readFileSync(this.fixturePath)).toString("utf8")) as DescriptDocument;
  }

  get name(): string {
    return `${path.basename(this.fixturePath).replace(/\.json\.gz$/, "")} (offline)`;
  }

  /** Back to the fixture as saved, with no injected failures. */
  reset(): void {
    this.doc = null;
    this.index = 0;
    this.head = "local-0";
    this.rejectPersists = 0;
    this.failPersists = 0;
    this.persistDelayMs = 0;
    this.breakSaves = 0;
    this.failChecks = 0;
    this.commits.length = 0;
  }

  inject(i: Injection): void {
    if (i.rejectPersists != null) this.rejectPersists = i.rejectPersists;
    if (i.failPersists != null) this.failPersists = i.failPersists;
    if (i.persistDelayMs != null) this.persistDelayMs = i.persistDelayMs;
    if (i.breakSaves != null) this.breakSaves = i.breakSaves;
    if (i.failChecks != null) this.failChecks = i.failChecks;
    if (i.moveHead) {
      this.index++;
      this.head = `foreign-${this.index}`;
    }
  }

  /** The document an edit is about to save: broken when a test asked for that (`breakSaves`). */
  outgoing(doc: DescriptDocument): DescriptDocument {
    if (this.breakSaves <= 0) return doc;
    this.breakSaves--;
    const broken = structuredClone(doc);
    const clip = must(broken.compositions.flatMap((c) => c.timeline.superTau.taus).find((t) => t.audioSegment && /\w/.test(t.text.string)), "clip with words to break the save with");
    clip.text.string += " injected words";
    return broken;
  }

  /** Is this start of the save check's worker one a test asked to fail (`failChecks`)? */
  checkFails(): boolean {
    return this.failChecks > 0 && this.failChecks-- > 0;
  }

  async load(_projectId: string): Promise<LoadedDoc> {
    this.doc ??= this.readFixture();
    return {
      doc: this.doc,
      project: { id: this.projectId, name: this.name },
      headRef: this.head,
      serverIndex: this.index,
    };
  }

  async mergeWarnings(): Promise<MergeWarning[]> {
    return [];
  }

  /** `<fixture dir>/audio/` — the fixture's own copies of its tracks, when it ships them. */
  private get fixtureAudioDir(): string {
    return path.join(path.dirname(this.fixturePath), "audio");
  }

  async audio(_projectId: string, assetGuid: string): Promise<string> {
    // A fixture that ships its audio (test/fixtures/ui-edit/audio/, DVC-tracked) uses only that,
    // so a run never depends on what this machine's cache happens to hold. Those files keep the
    // full track length (every offset stays valid) but are silent outside the span the fixture
    // plays, which is why they are a few MB of FLAC rather than ~1 GB of WAV.
    if (fs.existsSync(this.fixtureAudioDir)) {
      for (const ext of ["flac", "wav", "m4a", "audio"]) {
        const f = path.join(this.fixtureAudioDir, `${assetGuid}.${ext}`);
        if (fs.existsSync(f)) return f;
      }
      throw new Error(`offline: no audio for asset ${assetGuid} in ${this.fixtureAudioDir} — run \`dvc pull\` in the studio repo`);
    }
    const p = path.join(this.audioCacheDir, `${assetGuid}.audio`);
    if (!fs.existsSync(p)) {
      throw new Error(
        `offline: no cached audio for asset ${assetGuid} in ${this.audioCacheDir} — ` +
          `run the server once online on this project to warm the cache`,
      );
    }
    noteCacheUse(p);
    return p;
  }

  async persist(a: PersistArgs): Promise<{ newHeadRef: string; newServerIndex: number }> {
    const asked = Date.now();
    while (Date.now() - asked < this.persistDelayMs) await new Promise((r) => setTimeout(r, 20)); // read each time: 0 lets it go
    if (this.failPersists > 0) {
      this.failPersists--;
      throw new Error("offline: injected save failure");
    }
    if (this.rejectPersists > 0) {
      this.rejectPersists--;
      this.index++;
      const foreign = `foreign-${this.index}`;
      this.head = foreign;
      throw new StaleBaseError(`offline: injected lost race (head ${foreign} != base ${a.headRef})`, a.headRef, foreign);
    }
    if (a.headRef !== this.head) {
      throw new StaleBaseError(`offline: stale base (head ${this.head} != base ${a.headRef})`, a.headRef, this.head);
    }
    this.doc = a.editedDoc;
    this.index++;
    this.head = `local-${this.index}`;
    this.commits.push({ at: Date.now(), headRef: this.head, serverIndex: this.index });
    return { newHeadRef: this.head, newServerIndex: this.index };
  }

  async liveHead(): Promise<string | undefined> {
    return this.head;
  }

  /** Offline there is no log: the return gate does not run. */
  async commitLog(): Promise<CommitLog | null> {
    return this.log;
  }

  async list(): Promise<{ id: string; name: string }[]> {
    return [{ id: this.projectId, name: this.name }];
  }

  health(): Health {
    return { ok: true };
  }
}
