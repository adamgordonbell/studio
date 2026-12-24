// Which Python a checkout runs src/tools/helpers/*.py with (src/lib/python.ts): its own .venv, else its main checkout's, else
// an error that says what to run. A pinned version in ~/.studio-cache/versions is a git worktree with no .venv.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { mainCheckoutOf, PythonMissingError, venvPython } from "../src/lib/python";

function checkouts() {
  const base = mkdtempSync(path.join(tmpdir(), "studio-python-"));
  const main = path.join(base, "studio");
  const pinned = path.join(base, "versions", "abc123");
  mkdirSync(path.join(main, ".git", "worktrees", "abc123"), { recursive: true });
  mkdirSync(pinned, { recursive: true });
  writeFileSync(path.join(pinned, ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "abc123")}\n`);
  const venv = (root: string) => {
    mkdirSync(path.join(root, ".venv", "bin"), { recursive: true });
    const py = path.join(root, ".venv", "bin", "python");
    writeFileSync(py, "");
    chmodSync(py, 0o755);
    return py;
  };
  return { main, pinned, venv };
}

describe("venvPython", () => {
  it("finds a worktree's main checkout from its .git file", () => {
    const { main, pinned } = checkouts();
    expect(mainCheckoutOf(pinned)).toBe(main);
    expect(mainCheckoutOf(main)).toBeUndefined(); // .git is a folder: it is the main checkout
  });

  it("uses the checkout's own venv", () => {
    const { pinned, venv } = checkouts();
    const py = venv(pinned);
    expect(venvPython(pinned)).toBe(py);
  });

  it("falls back to the main checkout's venv, and says so", () => {
    const { main, pinned, venv } = checkouts();
    const py = venv(main);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(venvPython(pinned)).toBe(py);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path.join(main, ".venv")));
    warn.mockRestore();
  });

  it("says what to run when there is none", () => {
    const { main, pinned } = checkouts();
    expect(() => venvPython(pinned)).toThrow(PythonMissingError);
    expect(() => venvPython(pinned)).toThrow(new RegExp(`just setup-python\` in ${main}`));
  });
});
