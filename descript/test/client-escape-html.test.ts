import { expect, it } from "vitest";
import { escapeHtml } from "../client/util.js";

it("text reads back as itself, in an element or an attribute", () => {
  expect(escapeHtml('a<b> & "c"')).toBe("a&lt;b&gt; &amp; &quot;c&quot;");
});
