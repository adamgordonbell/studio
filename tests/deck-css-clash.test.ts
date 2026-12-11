import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classesInCss, deckCssClashes } from "../src/deck/css-clash";

describe("deck CSS clashes", () => {
  it("reads the classes a stylesheet's selectors style, not values or comments", () => {
    const css = `/* .gone */ .card, .cards > .x:hover { background: url(a.b.png); }
      @media (min-width: 1px) { .inner { color: red; } } .y{opacity:.5}`;
    expect([...classesInCss(css)].sort()).toEqual(["card", "cards", "inner", "x", "y"]);
    expect(
      [
        ...classesInCss(
          ".lane.on { opacity: 1 } .dot:not(.x) { top: 0 } div.t { left: 0 } .scene .msg { top: 0 }",
          true,
        ),
      ].sort(),
    ).toEqual(["dot", "t"]);
  });

  it("names a component that styles a class the deck's style.css styles", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deck-"));
    fs.writeFileSync(
      path.join(dir, "style.css"),
      ".card { padding: 1rem; } .title { font-size: 2rem; } .lane.on { opacity: 1; }",
    );
    fs.mkdirSync(path.join(dir, "components", "cam"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "components", "cam", "Stack.vue"),
      `<template><div class="card" /></template>\n<style scoped>.card { left: 0; } .ps-card { top: 0; } .on { opacity: 1; }</style>`,
    );
    fs.writeFileSync(path.join(dir, "components", "Ok.vue"), `<style scoped>.ok-title { top: 0; }</style>`);
    expect(deckCssClashes(dir)).toEqual([
      { component: path.join("components", "cam", "Stack.vue"), classes: ["card"] },
    ]);
  });
});
