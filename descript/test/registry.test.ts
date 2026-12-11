import { describe, it, expect, vi } from "vitest";
import { register, exec, type Widget, type CommandArgs } from "../client/registry.js";

// Unit tests for the client command registry (client/registry.ts). The module keeps ONE flat
// command table as module state, so these tests use distinct command ids to stay independent of
// one another (the table persists across `it`s within this file — it is a singleton by design).

describe("client command registry", () => {
  it("register + exec round-trips and passes the arg through", () => {
    let got: number | undefined;
    const w: Widget = {
      id: "test-roundtrip",
      mount() {},
      commands: [{ id: "problems.jump", run(arg) { got = arg; } }],
    };
    register(w);
    exec("problems.jump", 42);
    expect(got).toBe(42);
  });

  it("register + exec works for a no-arg command", () => {
    let fired = false;
    register({ id: "test-void", mount() {}, commands: [{ id: "goto", run() { fired = true; } }] });
    exec("goto");
    expect(fired).toBe(true);
  });

  it("register THROWS on a duplicate command id (deterministic boot-time collision)", () => {
    register({ id: "test-dup-a", mount() {}, commands: [{ id: "edit.redo", run() {} }] });
    expect(() =>
      register({ id: "test-dup-b", mount() {}, commands: [{ id: "edit.redo", run() {} }] }),
    ).toThrow(/duplicate command id/);
  });

  it("exec of an unknown id is a warn + no-op (never throws)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // A never-registered id (cast past the typed contract, which would reject it at compile time).
    const unknownId = "registry.no.such.command" as unknown as keyof CommandArgs;
    expect(() => exec(unknownId)).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("unknown command"));
    warn.mockRestore();
  });
});
