// client/keymap.ts — which binding a key press fires, and when focus means the key is not ours.
//
// Input: the bindings in precedence order and the event. Output: the one binding run, or none. It
// must not know what any key does, the store, or the page: the table itself is main.ts's.

/** The parts of the focused element that decide it (an HTMLElement fits). */
export interface FocusTarget {
  tagName: string;
  isContentEditable?: boolean;
  type?: string;
}

const NOT_TEXT = new Set(["checkbox", "radio", "range", "button", "submit", "reset", "color", "file"]);

/** Focus is somewhere a key types text: a text-like <input>, a <textarea>, contenteditable. A
 *  checkbox is not: ticking a layer must not turn the shortcuts off. */
export function typesText(t: FocusTarget | null): boolean {
  if (!t) return false;
  return t.isContentEditable === true || t.tagName === "TEXTAREA" || (t.tagName === "INPUT" && !NOT_TEXT.has(t.type ?? "text"));
}

/** A letter or digit is the focused element's own: it types, or it picks an option by name. */
export function takesLetters(t: FocusTarget | null): boolean {
  return typesText(t) || t?.tagName === "SELECT";
}

/** An arrow moves the caret, or changes what a list, a slider or a radio group says. */
export function takesArrows(t: FocusTarget | null): boolean {
  return takesLetters(t) || (t?.tagName === "INPUT" && (t.type === "range" || t.type === "radio"));
}

export const focusOf = (e: Event): FocusTarget | null => e.target as FocusTarget | null;

export interface KeyBinding {
  /** doc only — what the row is, for the reader */
  key: string;
  match(e: KeyboardEvent): boolean;
  /** Focus that keeps the key for itself; the press then falls through to later rows. */
  not?(t: FocusTarget | null): boolean;
  prevent?: boolean;
  /** What it does in Music mode: the same ("too"), or it is a key of that mode alone ("only"). A row without
   *  this is a key of cutting, and Music mode does not have it. */
  music?: "too" | "only";
  run(e: KeyboardEvent): void;
  /** keys panel: short human description. Rows WITHOUT a hint don't appear in the panel.
   *  A function is resolved on every panel refresh, so a key whose meaning depends on what
   *  is armed can NAME its current action instead of describing one rule's case. */
  hint?: string | (() => string);
  /** keys panel: the row's STATE gate (the non-key half of `match`), evaluated live to
   *  light/dim the panel row. Omitted = always available. Display only: dispatch still goes
   *  through match/not. */
  when?(): boolean;
}

/** The rows there are, in Music mode and out of it. */
export const rowsIn = (rows: readonly KeyBinding[], music: boolean): KeyBinding[] => rows.filter((b) => (music ? !!b.music : b.music !== "only"));

/** Run the first row that matches and is not held off by focus. */
export function dispatchKey(rows: readonly KeyBinding[], e: KeyboardEvent): KeyBinding | null {
  for (const b of rows) {
    if (!b.match(e) || b.not?.(focusOf(e))) continue;
    if (b.prevent) e.preventDefault();
    b.run(e);
    return b;
  }
  return null;
}
