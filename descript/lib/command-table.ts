/**
 * command-table.ts — what each `descript` command asks of whoever types it, as data: the one place that
 * says it.
 *
 *   in      nothing
 *   out     per command: what its first argument is, how it saves, its exit codes, and the commands it
 *           may name as what to run next
 *   owns    the names of the commands, and those facts. The command line's reader (cli/flags.ts), help
 *           (cli/help.ts) and the advice commands print (lib/command-line.ts) all take them from here
 *   not     prose, groups, files (cli/commands.ts), nor how a command works
 */

/** What the first word after the command is.
 *   episode              a folder, its data.toml or its number; none = the nearest data.toml at or above
 *   project              an id, a URL, or part of a name
 *   project-id           its full id only
 *   open-editor          nothing: it works on the project the editor has loaded, which `--project` names
 *   operation, verb      which of its operations; a project follows
 *   file                 a file or folder that is not an episode's draft
 *   other                something of its own: `descript help <command>` says */
export type FirstArg = "episode" | "project" | "project-id" | "project-or-episode" | "project-or-backup" | "open-editor" | "draft" | "file" | "operation" | "verb" | "other" | "none";

/** What it does to the project, or to the files it is there to change, with no flag about saving. */
export type Saves = "saves-unless-dry-run" | "needs-apply" | "read-only" | "saves-at-once";

/** What each means: `EXIT` and `EXIT_MEANS`, cli/exit.ts. */
export type ExitCode = 0 | 1 | 2 | 3 | 4;

/** The editor has one project loaded, and whoever is at its page can load another at any time. So a command
 *  that works on the loaded one names the project it means, `--project <id>`, with every request it makes, and
 *  the server refuses the request when that is not the one it has.
 *   required           it writes: without the flag nothing is done
 *   checked-if-given   it only reads: without the flag it reads the loaded one, and its first line names it */
export type NamesProject = "required" | "checked-if-given";

/** `first: "open-editor"` has to say how it names its project. So does a command with a first argument of its
 *  own where one of its flags (`editorWith`) sends it through the editor. `reading`: what of a command only
 *  reads, where the command is `required`: that is `checked-if-given`. */
type InEditor =
  | { readonly first: "open-editor"; readonly project: NamesProject; readonly reading?: readonly string[]; readonly editorWith?: undefined }
  | { readonly first: Exclude<FirstArg, "open-editor">; readonly project: "required"; readonly editorWith: string; readonly reading?: undefined }
  | { readonly first: Exclude<FirstArg, "open-editor">; readonly project?: undefined; readonly editorWith?: undefined; readonly reading?: undefined };

export type Contract<Name extends string = string> = InEditor & {
  readonly saves: Saves;
  /** it only reads unless one of these flags is given; `saves` is how it saves then */
  readonly onlyWith?: readonly string[];
  /** of a command that takes operations: the ones that save nothing without `--apply`, having no undo. A run with
   *  one of them in it is a dry run until then */
  readonly applyFor?: readonly string[];
  readonly exits: readonly ExitCode[];
  readonly next: readonly Name[];
};

const TABLE = {
  // ── build & edit ──
  build: { first: "project", saves: "saves-unless-dry-run", exits: [0, 1, 2, 4], next: ["check", "pull", "apply", "pin", "pins", "sync", "revert"] },
  pin: { first: "draft", saves: "saves-unless-dry-run", exits: [0, 2], next: ["apply", "build"] },
  pins: { first: "episode", saves: "saves-unless-dry-run", exits: [0, 1, 2], next: ["apply", "pull", "sync"] },
  swap: { first: "project", saves: "needs-apply", exits: [0, 1, 2, 4], next: ["pin", "pull", "check", "revert"] },
  edit: { first: "operation", saves: "saves-unless-dry-run", applyFor: ["adopt-rollup"], exits: [0, 1, 2, 4], next: ["sync", "pull", "check", "revert", "clone"] },
  "edit-comp": { first: "project", saves: "needs-apply", exits: [0, 1, 2, 4], next: ["pull", "check", "revert"] },
  "comp-pull": { first: "project", saves: "read-only", exits: [0, 2], next: ["comp-push"] },
  "comp-push": { first: "project", saves: "needs-apply", exits: [0, 1, 2, 3, 4], next: ["comp-pull", "pull", "check", "revert"] },
  "comp-seams": { first: "file", saves: "read-only", exits: [0, 2], next: [] },
  "comp-times": { first: "file", saves: "read-only", exits: [0, 2], next: [] },
  "patch-word": { first: "project", saves: "needs-apply", exits: [0, 1, 2, 4], next: ["pull", "check", "revert"] },
  "add-narration": { first: "project", saves: "saves-unless-dry-run", exits: [0, 1, 2, 3, 4], next: ["pull", "check", "revert"] },
  beds: { first: "project", saves: "needs-apply", exits: [0, 1, 2, 4], next: ["check", "revert"] },
  music: { first: "verb", saves: "needs-apply", exits: [0, 1, 2, 3, 4], next: ["check", "revert"] },
  "full-pipeline": { first: "draft", saves: "saves-unless-dry-run", exits: [0, 1, 2, 4], next: ["build"] },
  apply: { first: "episode", saves: "needs-apply", exits: [0, 1, 2, 3, 4], next: ["check", "pull", "apply", "pins", "build", "sync", "revert", "dump", "edit-comp"] },
  revert: { first: "project-or-episode", project: "required", editorWith: "open", saves: "needs-apply", exits: [0, 1, 2, 3, 4], next: ["revert", "sync", "pull", "check"] },
  tidy: { first: "project-or-episode", saves: "needs-apply", exits: [0, 1, 2, 3, 4], next: ["tidy", "check", "revert", "label", "edit"] },
  "fix-run": { first: "project-or-episode", saves: "needs-apply", exits: [0, 1, 2, 3, 4], next: ["fix-run", "lint", "revert", "sync", "pull", "check"] },

  // ── create & media ──
  create: { first: "other", saves: "saves-at-once", exits: [0, 1, 2], next: ["fst", "lint"] },
  "add-sequence": { first: "project", saves: "needs-apply", exits: [0, 1, 2, 4], next: ["set-video", "sync", "check", "revert"] },
  "add-media": { first: "project-id", saves: "saves-at-once", exits: [0, 1, 2], next: ["fst", "lint"] },
  "rename-voices": { first: "project", saves: "saves-unless-dry-run", exits: [0, 1, 2], next: ["check", "revert"] },
  "set-video": { first: "project", saves: "saves-unless-dry-run", exits: [0, 1, 2, 4], next: ["check", "revert"] },
  "replace-media": { first: "project", saves: "saves-unless-dry-run", exits: [0, 1, 2, 4], next: ["check", "label", "revert"] },

  // ── backup & restore ──
  backup: { first: "project", saves: "read-only", exits: [0, 2], next: ["import"] },
  "restore-alignment": { first: "project", saves: "saves-unless-dry-run", exits: [0, 1, 2], next: ["check", "lint"] },
  import: { first: "file", saves: "saves-at-once", exits: [0, 1, 2], next: [] },
  clone: { first: "project", saves: "saves-at-once", exits: [0, 2], next: [] },
  "pull-sources": { first: "file", saves: "read-only", exits: [0, 2], next: ["backup"] },
  "pull-asset": { first: "other", saves: "read-only", exits: [0, 1], next: [] },
  validate: { first: "project-or-backup", saves: "read-only", exits: [0, 1, 2], next: [] },
  lint: { first: "project", saves: "saves-unless-dry-run", onlyWith: ["fix", "dry-run"], exits: [0, 1, 2, 4], next: ["edit", "sync", "pull", "check", "revert"] },
  check: { first: "episode", saves: "read-only", exits: [0, 1, 2, 3], next: ["pull", "apply", "build", "sync", "replace-sequence-transcript", "pin", "pins", "label", "edit", "lint"] },

  // ── transcript round-trip ──
  settle: { first: "episode", saves: "saves-unless-dry-run", exits: [0, 1, 2, 3], next: ["settle", "check", "sync", "pull", "apply"] },
  sync: { first: "episode", saves: "saves-unless-dry-run", exits: [0, 1, 2], next: ["check", "pull", "apply"] },
  pull: { first: "episode", saves: "saves-unless-dry-run", exits: [0, 1, 2], next: ["check", "sync", "apply", "pull", "build", "pin", "pins"] },
  "replace-sequence-transcript": { first: "project", saves: "saves-unless-dry-run", exits: [0, 1, 2], next: ["edit", "dump", "sync", "apply", "clone", "check", "pull", "revert"] },
  "insert-words": { first: "project", saves: "needs-apply", exits: [0, 1, 2, 3], next: ["edit", "sync", "check", "pull", "revert"] },
  "carry-transcript": { first: "project", saves: "saves-unless-dry-run", exits: [0, 1, 2], next: ["sync", "check", "pull", "revert"] },
  "repair-timings": { first: "project", saves: "saves-unless-dry-run", exits: [0, 1, 2], next: ["sync", "check", "pull", "revert"] },

  // ── dump & export ──
  dump: { first: "project", saves: "read-only", exits: [0, 2], next: ["lint", "edit"] },
  "export-edits": { first: "project-id", saves: "read-only", exits: [0, 2], next: [] },
  "pull-take": { first: "other", saves: "saves-at-once", exits: [0, 2], next: [] },
  "sync-edits": { first: "file", saves: "saves-at-once", exits: [0, 1, 2], next: [] },
  export: { first: "project", saves: "saves-unless-dry-run", exits: [0, 2], next: [] },
  "export-wav": { first: "project", saves: "read-only", exits: [0, 2], next: [] },

  // ── compositions ──
  "copy-composition": { first: "project", saves: "saves-at-once", exits: [0, 1, 2, 4], next: ["revert"] },
  markers: { first: "project", saves: "saves-unless-dry-run", onlyWith: ["from", "set-from"], exits: [0, 1, 2, 4], next: ["pull", "check", "revert"] },
  chapters: { first: "project", saves: "read-only", exits: [0, 2], next: ["markers"] },
  open: { first: "open-editor", project: "checked-if-given", saves: "read-only", exits: [0, 1, 2], next: ["fst"] },
  problems: { first: "open-editor", project: "required", reading: ["list", "next", "show", "review", "fix --list"], saves: "saves-at-once", exits: [0, 1, 2, 3], next: ["problems", "edge", "mute", "cut", "spread", "revert", "sync", "pull", "check"] },
  "filler-baseline": { first: "other", saves: "read-only", exits: [0, 2], next: ["problems"] },
  plays: { first: "open-editor", project: "checked-if-given", saves: "read-only", exits: [0, 1, 2], next: ["edge", "cut"] },
  level: { first: "open-editor", project: "checked-if-given", saves: "read-only", exits: [0, 1, 2], next: [] },
  goto: { first: "open-editor", project: "checked-if-given", saves: "read-only", exits: [0, 1, 2], next: ["goto"] },
  edge: { first: "open-editor", project: "required", saves: "saves-at-once", exits: [0, 1, 2, 3], next: ["problems", "revert", "sync", "pull", "check"] },
  mute: { first: "open-editor", project: "required", saves: "saves-at-once", exits: [0, 1, 2, 3], next: ["problems", "revert", "sync", "pull", "check"] },
  cut: { first: "open-editor", project: "required", saves: "saves-at-once", exits: [0, 1, 2, 3], next: ["problems", "revert", "sync", "pull", "check"] },
  spread: { first: "open-editor", project: "required", saves: "saves-at-once", exits: [0, 1, 2, 3], next: ["problems", "revert", "sync", "pull", "check"] },
  seams: { first: "project", saves: "read-only", exits: [0, 2], next: [] },
  "delete-composition": { first: "project", saves: "saves-unless-dry-run", exits: [0, 1, 2, 4], next: ["revert"] },
  "delete-sequence": { first: "project", saves: "needs-apply", exits: [0, 1, 2, 4], next: ["revert"] },

  // ── labeling & view ──
  label: { first: "project", saves: "read-only", exits: [0, 2], next: [] },
  tile: { first: "other", saves: "read-only", exits: [0, 1, 2], next: [] },
  view: { first: "project", saves: "read-only", exits: [0, 2], next: [] },
  fst: { first: "project-id", saves: "saves-at-once", onlyWith: ["allow-write"], exits: [0, 2, 4], next: ["fst"] },
  questions: { first: "verb", saves: "read-only", exits: [0, 2], next: [] },
  "reset-fixture": { first: "none", saves: "saves-at-once", exits: [0, 1, 2], next: [] },

  // ── motion ──
  "sync-motion": { first: "file", saves: "saves-at-once", exits: [0, 2], next: [] },

  // ── management ──
  info: { first: "project-or-backup", saves: "read-only", exits: [0, 2], next: [] },
  history: { first: "project", saves: "read-only", exits: [0, 2], next: [] },
  list: { first: "none", saves: "read-only", exits: [0, 2], next: [] },
  rename: { first: "project-id", saves: "saves-unless-dry-run", exits: [0, 2, 3], next: [] },
  delete: { first: "project-id", saves: "saves-at-once", exits: [0, 1, 2, 3], next: [] },
  clean: { first: "none", saves: "saves-at-once", exits: [0, 2], next: [] },
  "prune-cache": { first: "none", saves: "saves-unless-dry-run", onlyWith: ["prune", "days"], exits: [0, 2], next: [] },
  "prune-audio": { first: "none", saves: "saves-at-once", onlyWith: ["prune"], exits: [0, 2], next: [] },

  // ── compare & test ──
  compare: { first: "draft", saves: "read-only", exits: [0, 1, 2], next: [] },
  "compare-live": { first: "draft", saves: "read-only", exits: [0, 1, 2], next: [] },
  roundtrip: { first: "project-id", saves: "saves-at-once", exits: [0, 1, 2], next: [] },
  "live-walk": { first: "none", saves: "saves-at-once", exits: [0, 1, 2, 3], next: [] },
} as const satisfies Record<string, Contract>;

export type CommandName = keyof typeof TABLE;
export type ContractOf<N extends CommandName> = (typeof TABLE)[N];
/** The commands that can work on the project the editor has loaded. */
export type EditorCommand = { [N in CommandName]: ContractOf<N> extends { readonly project: NamesProject } ? N : never }[CommandName];
/** The commands `N` may name as what to run next. */
export type NextOf<N extends CommandName> = ContractOf<N>["next"][number];

/** Every command's row. That a `next` is a command is checked here, by the type. */
export const CONTRACTS: Readonly<Record<CommandName, Contract<CommandName>>> = TABLE;
export const COMMAND_NAMES = Object.keys(TABLE) as CommandName[];
export const isCommandName = (s: string): s is CommandName => Object.hasOwn(TABLE, s);

/** Does a run of these operations, as typed (`a,b`), save nothing until `--apply`? */
export const waitsForApply = (name: CommandName, operations: string): boolean => operations.split(",").some((op) => CONTRACTS[name].applyFor?.includes(op));

/** How it saves, as the end of a sentence that begins with its name. */
export function savesHow({ saves, onlyWith, applyFor }: Contract): string {
  const how = { "saves-unless-dry-run": "saves unless --dry-run", "needs-apply": "is already a dry run: nothing is saved until --apply", "read-only": "only reads: it saves nothing", "saves-at-once": "saves at once: it has no --dry-run" }[saves];
  if (applyFor) return `${how}, but for ${applyFor.join(", ")}, which has no undo and saves nothing until --apply`;
  return onlyWith ? `only reads without ${onlyWith.filter((f) => f !== "dry-run").map((f) => `--${f}`).join(" or ")}; with that it ${how}` : how;
}

/** Does `name` need its `--project`? `doing`: which of its operations it is asked for, as typed. */
export const needsProject = (name: EditorCommand, doing?: string): boolean => {
  const { project, reading } = CONTRACTS[name];
  return project === "required" && !(doing !== undefined && reading?.includes(doing));
};

/** How it names its project, for `descript help <command>`; undefined for one that never works on the loaded one. */
export function projectHow({ project, editorWith, reading }: Contract): string | undefined {
  if (project === undefined) return undefined;
  const checked = "checked when given; without it the first line says which project was read";
  const how = project === "checked-if-given" ? checked : `required${reading ? ` (${reading.join(", ")}: ${checked})` : ""}`;
  return `--project <id>${editorWith ? `, with --${editorWith}` : ""}: ${how}. Refused when the editor has another one loaded`;
}

/** What a command with this kind of first argument is given. */
export const FIRST_ARG: Record<FirstArg, string> = {
  episode: "an episode: its folder, its data.toml or its number; none means the nearest data.toml at or above here",
  project: "a project: its id, its URL, or 6 or more letters of its name or id",
  "project-id": "a project, by its full id",
  "project-or-episode": "a project (id, URL or part of its name) or an episode (folder, data.toml or number)",
  "project-or-backup": "a project (its id or URL) or a .debackup file",
  "open-editor": "no first argument: it works on the project the editor has loaded (`descript open` says which)",
  draft: "a draft (.md)",
  file: "a file or folder",
  operation: "the operation, then the project",
  verb: "what to do, then the project",
  other: "its own: see below",
  none: "nothing: it takes flags only",
};
