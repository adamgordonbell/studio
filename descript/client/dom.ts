// client/dom.ts — the DOM lookup helper, and where the pointer is on a canvas; shared by every
// module that touches the page.
//
// `A("#fold")` was declared five times over (main, fold, problems, transport, source-lane,
// edits-controller), identical body and identical comment, because the widget split copied it
// out of main.ts with the bodies it served. One definition instead.
//
// It stays separate from util.ts on purpose: util.ts is the pure DOM-free leaf and imports
// nothing, which is what lets it be imported anywhere without dragging a graph along. This is
// its DOM-touching counterpart — also a leaf, also imports nothing.
//
// The `any` return is deliberate and unchanged from the original: the call sites read `.value`,
// `.textContent`, `.checked`, `.style`, `.clientWidth` off elements they know by id, and typing
// this `HTMLElement | null` would demand a cast or a null check at ~135 sites for no bug caught.
// The strict client program (client/tsconfig.check.json) is the real type gate.

/** `document.querySelector`, for the client's by-id lookups. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped on purpose, see above
export const A = (q: string): any => document.querySelector(q);

/** A canvas's 2D context. The browser gives none only to a canvas already used for another kind. */
export function context2d(c: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error(`no 2D context for canvas #${c.id}`);
  return ctx;
}

/** The pointer in canvas px. */
export function pointIn(c: HTMLCanvasElement, e: MouseEvent): { x: number; y: number } {
  const r = c.getBoundingClientRect();
  return { x: ((e.clientX - r.left) / r.width) * c.width, y: ((e.clientY - r.top) / r.height) * c.height };
}
