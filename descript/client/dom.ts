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
// An id has a type here. One that is always on the page (cli/fst-html.ts writes the shell) needs
// no null check; one a banner or a row adds may not be there, and its type says so.

/** The page's own elements that are more than an HTMLElement. */
interface PageElements {
  "#fold": HTMLCanvasElement;
  "#src": HTMLCanvasElement;
  "#music": HTMLCanvasElement;
  "#musicstrip": HTMLCanvasElement;
  "#goto": HTMLInputElement;
  "#speed": HTMLSelectElement;
  "#pickComp": HTMLSelectElement;
  "#pickProject": HTMLSelectElement;
  "#chainLink": HTMLAnchorElement;
  "#relintBtn": HTMLButtonElement;
  "#removeAllBtn": HTMLButtonElement;
  "#rmsBtn": HTMLButtonElement;
  "#undoBtn": HTMLButtonElement;
  "#redoBtn": HTMLButtonElement;
}
/** On the page only at times: a banner while it is up, or a control an older server's shell has. */
interface PassingElements {
  "#helpBtn": HTMLElement;
  "#helpPop": HTMLElement;
  "#layersBtn": HTMLElement;
  "#stalewarn": HTMLElement;
  "#stalego": HTMLButtonElement;
  "#clientstale": HTMLElement;
  "#clientgo": HTMLButtonElement;
  "#clientlater": HTMLButtonElement;
  "#linterr": HTMLElement;
  "#lintnotrun": HTMLElement;
  "#tripwarn": HTMLElement;
  "#tripx": HTMLElement;
  "#ackmerges": HTMLButtonElement;
}
type ElementOf<Q extends string> =
  Q extends keyof PageElements ? PageElements[Q]
  : Q extends keyof PassingElements ? PassingElements[Q] | null
  : Q extends `#${string}` ? HTMLElement : Element | null;

/** `document.querySelector`, for the client's by-id lookups. */
export const A = <Q extends string>(q: Q) => document.querySelector(q) as ElementOf<Q>;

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
