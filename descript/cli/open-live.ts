/**
 * open-live.ts — how a command opens a project it may write to.
 *
 *   in      the project, whether this run saves, and `resolve`: everything typed on the command line
 *           that means something in the project (a composition, a track, a sequence, a clip's number)
 *   out     the project as it stands after the return gate, with what `resolve` made of it
 *   owns    the order: load, resolve, then the gate, then the work
 *   not     what the command does with it, or how it ends (cli/live-edit.ts)
 *
 * The gate can save a reset (cli/return-gate.ts), so a command that is about to refuse must have
 * refused by then: eight commands once asked it first, and a mistyped composition name committed
 * a reset to a live project and then failed. Nothing else may call the gate (studio/gate-by-open-live),
 * and no name is looked up after this (studio/names-before-gate).
 */
import { refuseUnlessHead } from "../lib/receipt.js";
import { ProjectStore } from "../lib/store/project-store.js";
import type { TimeLimit } from "../lib/time-limit.js";
import type { DescriptDocument, ProjectInfo, ResolvedProject } from "../lib/types.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";

/** A loaded project whose names are resolved: what the gate may be asked about. */
export interface Opened<T> {
  store: ProjectStore;
  projectId: string;
  project: ResolvedProject;
  projectInfo: ProjectInfo;
  /** the document as Descript has it, before the repairs a load makes; only without `share` */
  stored: DescriptDocument;
  target: T;
}

export interface Opening<T> {
  /** Does this run save? A dry run gets the gate's report and is never stopped by it. It may hang on
   *  the target: a delete that wants confirming writes nothing. */
  apply: boolean | ((target: T) => boolean);
  /** false for a run the gate has no part in: a listing, an op that reads no sequence text */
  gate?: boolean;
  /** `--if-head`: refused before the gate can write, when the project is at another revision */
  ifHead?: string;
  /** `ProjectStore.load`'s */
  force?: boolean;
  share?: boolean;
  /** runs the gate's save, for a command with a time limit (lib/time-limit.ts) */
  saving?: TimeLimit["saving"];
  /** What the command line means in this project. Throws or exits when it means nothing there: put every
   *  reason to refuse that can be known by now in it. Asked again of the project a reset has changed. */
  resolve: (project: ResolvedProject, projectInfo: ProjectInfo) => T | Promise<T>;
}

export async function openLive<T>(jwt: string, projectId: string, o: Opening<T>): Promise<Opened<T>> {
  const store = new ProjectStore(jwt);
  const load = async (): Promise<Opened<T>> => {
    const { project, projectInfo, stored } = await store.load(projectId, { force: o.force, share: o.share });
    return { store, projectId, project, projectInfo, stored, target: await o.resolve(project, projectInfo) };
  };
  const opened = await load();
  if (o.ifHead !== undefined) refuseUnlessHead(o.ifHead, store.loaded(projectId).headRef);
  if (o.gate === false) return opened;
  const apply = typeof o.apply === "function" ? o.apply(opened.target) : o.apply;
  const { reset } = await returnGateBeforeEdit(opened, { ...gateFlags(), dryRun: !apply, force: o.force, saving: o.saving });
  return reset ? load() : opened;
}
