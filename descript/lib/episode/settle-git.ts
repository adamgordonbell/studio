/**
 * settle-git.ts — the commit of an episode's own files, and no others.
 *
 *   in      the files, by name
 *   out     which of them differ from the last commit; a commit of those; the push
 *   owns    that nothing else goes into the commit, staged or not, and that what was staged stays staged
 *   not     which files are the episode's (cli/settle.ts)
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { Refused } from "../refused.js";

export class EpisodeGit {
  private constructor(readonly top: string) {}

  /** The repository a folder is in. Refused where a commit of a few files cannot be made. */
  static at(dir: string): EpisodeGit {
    const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" });
    if (r.status !== 0) throw new Refused(`${dir} is in no git repository, so there is nothing to commit to`);
    const git = new EpisodeGit(fs.realpathSync(r.stdout.trim()));
    if (git.ask("symbolic-ref", "-q", "HEAD").status !== 0) throw new Refused(`${git.top} is on no branch: a commit made there would be lost`);
    for (const f of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"])
      if (fs.existsSync(path.resolve(git.top, git.run("rev-parse", "--git-path", f)))) throw new Refused(`${git.top} is in the middle of a merge, a rebase or the like: finish it first`);
    return git;
  }

  private ask(...args: string[]) {
    return spawnSync("git", ["--literal-pathspecs", ...args], { cwd: this.top, encoding: "utf8", maxBuffer: 1 << 28 });
  }
  private run(...args: string[]): string {
    const r = this.ask(...args);
    if (r.status !== 0) throw new Error(`git ${args[0]} failed:\n${(r.stderr || r.stdout).trim()}`);
    return r.stdout.replace(/\n$/, "");
  }

  /** Those of the files that are in this repository, by their path in it, and the others. */
  within(files: readonly string[]): { ours: string[]; outside: string[] } {
    const real = (f: string): string => (fs.existsSync(f) ? fs.realpathSync(f) : path.join(real(path.dirname(f)), path.basename(f)));
    const ours: string[] = [], outside: string[] = [];
    for (const f of new Set(files)) {
      const rel = path.relative(this.top, real(f));
      if (rel.startsWith("..") || path.isAbsolute(rel)) outside.push(f);
      else ours.push(rel);
    }
    return { ours, outside };
  }

  /** Which of them the last commit does not have as they are now. One that git ignores is not among them. */
  changed(files: readonly string[]): string[] {
    if (!files.length) return [];
    return this.run("status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...files).split("\0").flatMap((l) => (l ? [l.slice(3)] : []));
  }

  /** What else in a folder is not committed: said, and left. */
  othersIn(dir: string, but: readonly string[]): string[] {
    return this.changed([path.relative(this.top, fs.realpathSync(dir)) || "."]).filter((f) => !but.includes(f));
  }

  /** The new commit's short name. `--only`: whatever else is staged is not in it, and stays staged. */
  commit(files: readonly string[], message: string): string {
    this.run("add", "--", ...files);
    this.run("commit", "--only", "-m", message, "--", ...files);
    return this.run("rev-parse", "--short", "HEAD");
  }

  /** How many commits a push would send; undefined with nowhere to push to. */
  ahead(): number | undefined {
    const r = this.ask("rev-list", "--count", "@{upstream}..HEAD");
    return r.status === 0 ? Number(r.stdout) : undefined;
  }

  /** To the branch this one follows, by its name there. Why not, when it did not go. */
  push(): string | undefined {
    const branch = this.run("symbolic-ref", "--short", "HEAD"), remote = this.run("config", `branch.${branch}.remote`), to = this.run("config", `branch.${branch}.merge`);
    const r = this.ask("push", remote, `HEAD:${to}`);
    return r.status === 0 ? undefined : r.stderr.trim();
  }
}
