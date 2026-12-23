// A write from another site's page is refused; the editor's own page and the command line are not.
import { describe, expect, it } from "vitest";
import { crossSiteRefusal } from "../lib/fst/same-site.js";

describe("crossSiteRefusal", () => {
  it("lets the editor's own page write, by whatever name it was opened", () => {
    expect(crossSiteRefusal("POST", "http://127.0.0.1:4100", "127.0.0.1:4100")).toBeNull();
    expect(crossSiteRefusal("POST", "http://go", "go")).toBeNull();
    expect(crossSiteRefusal("POST", "http://Adams-MacBook-Pro.local", "adams-macbook-pro.local")).toBeNull();
    expect(crossSiteRefusal("POST", "http://go", "127.0.0.1:4100", "go")).toBeNull();
  });
  it("lets a request with no Origin write: the command line and the tests", () => {
    expect(crossSiteRefusal("POST", undefined, "127.0.0.1:4100")).toBeNull();
  });
  it("refuses a write from a page on another site, a sandboxed page, or another port", () => {
    expect(crossSiteRefusal("POST", "https://example.com", "127.0.0.1:4100")).toMatch(/example\.com/);
    expect(crossSiteRefusal("POST", "null", "127.0.0.1:4100")).toMatch(/another site/);
    expect(crossSiteRefusal("POST", "http://127.0.0.1:3000", "127.0.0.1:4100")).toMatch(/refused/);
    expect(crossSiteRefusal("DELETE", "https://example.com", "go")).toMatch(/refused/);
  });
  it("does not check reads", () => {
    expect(crossSiteRefusal("GET", "https://example.com", "127.0.0.1:4100")).toBeNull();
  });
});
