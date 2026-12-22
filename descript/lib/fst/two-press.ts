/**
 * two-press.ts — press once to arm, again to do it. A batch or a clear asks this way because a native
 * dialog would block the page.
 *
 * In: which thing is pressed (`key`) and what it does. Out: whether that thing is armed. Pressing
 * another, `keep`ing another, or waiting disarms it. It must not know what is drawn: `changed` runs
 * when the armed one changes, and the caller draws.
 */
export interface TwoPress {
  isArmed(key: string): boolean;
  press(key: string, fire: () => void): void;
  /** the thing on offer is now `key`, or nothing: anything else armed is not any more */
  keep(key: string | null): void;
}

/** ms an armed press waits for the second one */
export const ARMED_MS = 4000;

export function twoPress(changed: () => void): TwoPress {
  let armed: { key: string; timer: ReturnType<typeof setTimeout> } | null = null;
  const disarm = (): void => {
    if (armed) clearTimeout(armed.timer);
    armed = null;
  };
  return {
    isArmed: (key) => armed?.key === key,
    keep: (key) => {
      if (armed && armed.key !== key) disarm();
    },
    press(key, fire) {
      const second = armed?.key === key;
      disarm();
      if (second) fire();
      else armed = { key, timer: setTimeout(() => { armed = null; changed(); }, ARMED_MS) };
      changed();
    },
  };
}
