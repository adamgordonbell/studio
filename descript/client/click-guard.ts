// client/click-guard.ts — "that press was a gesture, so the click it ends in is not a seek".
//
// Input: a gesture saying it has the press. Output: whether the click now arriving is that one. It
// must not know which gesture, or what a click does. The claim always ends with the press: a
// release off the canvas fires no click, and a claim left standing would eat the next real one.

export interface ClickGuard {
  /** From a mouseup: the click that follows it at once, if any. */
  released(): void;
  /** From a mousedown: the click this press will end in, whenever that is. */
  pressed(): void;
  /** From the click handler: is this click claimed? Ends the claim. */
  claimed(): boolean;
}

/** The browser half, swapped out in tests. */
export interface PressEnd {
  /** run after the click that follows this mouseup */
  afterClick(fn: () => void): void;
  /** run at the next mouseup, wherever it is */
  onRelease(fn: () => void): void;
}
const inBrowser: PressEnd = {
  afterClick: (fn) => { setTimeout(fn, 0); },
  onRelease: (fn) => { window.addEventListener("mouseup", fn, { once: true, capture: true }); },
};

export function clickGuard(end: PressEnd = inBrowser): ClickGuard {
  let claim = false;
  const released = (): void => { claim = true; end.afterClick(() => { claim = false; }); };
  return {
    released,
    pressed() { claim = true; end.onRelease(released); },
    claimed() { const was = claim; claim = false; return was; },
  };
}

/** One per canvas: a marquee on either is run by the fold widget. */
export const foldClicks = clickGuard();
export const srcClicks = clickGuard();
