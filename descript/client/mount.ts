// client/mount.ts — where this app is being served from.
//
// fst's server routes are all root-absolute (`/doc`, `/peaks`, `/chain/<ep>/audio`),
// which is fine when it owns the origin (http://localhost:8772) but breaks the moment it is
// proxied under a path prefix (http://tools.example/audio-editor). Every outbound request has
// to carry the prefix, so it lives here and nowhere else.
//
// The prefix is discovered server-side from the `X-Forwarded-Prefix` header the reverse
// proxy sets, and emitted into both page shells as `<base href="...">`. We read it back
// from `document.baseURI` rather than `location.pathname`, because the chain view
// lives at a real path (`/chain/<episode>`, not a query) — deriving the mount from
// the current URL would silently swallow `/chain/<episode>` as part of the prefix.
//
// At the origin root the base is "/", MOUNT is "", and u() is the identity, so the
// bare-host deployment is bit-for-bit unchanged.

/** Path prefix the app is mounted at: "" at the origin root, "/audio-editor" behind a proxy that serves it there. */
export const MOUNT: string = (() => {
  try {
    return new URL(document.baseURI).pathname.replace(/\/+$/, "");
  } catch {
    return ""; // no DOM (unit tests) — behave like the root mount
  }
})();

/** Prefix a root-absolute server path with the mount: u("/doc?comp=x") -> "/audio-editor/doc?comp=x". */
export function u(path: string): string {
  return MOUNT + path;
}
