import { describe, it, expect } from "vitest";
import { componentRegistry } from "../src/renderer/componentRegistry";

describe("componentRegistry", () => {
  const expectedKeys = [
    "video",
    "audio",
    "caption",
    "mask",
    "title-card",
    "img",
    "title",
    "name-card",
    "info-card",
    "lower-third",
    "confetti",
    "speedometer",
    "transition",
    "compare",
    "sequence",
    "shot",
    "overlay",
    "list-panel",
    "list-section-intro",
    "definition-run",
    "gauge-run",
    "stack",
    "pip",
    "deck-over",
  ];

  it("has all expected component keys", () => {
    for (const key of expectedKeys) {
      expect(componentRegistry).toHaveProperty(key);
    }
  });

  it("each registered entry is a function", () => {
    for (const key of expectedKeys) {
      expect(typeof componentRegistry[key]).toBe("function");
    }
  });

  it("does not contain unregistered keys beyond expected set", () => {
    const registeredKeys = Object.keys(componentRegistry);
    for (const key of registeredKeys) {
      expect(expectedKeys).toContain(key);
    }
  });
});
