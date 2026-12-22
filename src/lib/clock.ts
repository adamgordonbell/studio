// Times as m:ss for what a command prints. The seconds are rounded first and carried into the minute, so a time just
// short of a minute prints as 1:00.0, never 0:60.0.

const label = (minutes: number, seconds: number, digits: number): string => {
  const s = seconds.toFixed(digits);
  const [m, ss] = Number(s) >= 60 ? [minutes + 1, (0).toFixed(digits)] : [minutes, s];
  return `${m}:${ss.padStart(digits + 3, "0")}`;
};

/** 91500 → "1:31.5" */
export const clockTenths = (ms: number): string => label(Math.floor(ms / 60000), (ms % 60000) / 1000, 1);

/** 91500 → "1:31.50" */
export const clockHundredths = (ms: number): string => label(Math.floor(ms / 60000), (ms % 60000) / 1000, 2);

/** The same from seconds, to `digits` decimals: (91.5, 1) → "1:31.5". Its own function because a time on the edge of
 *  two labels (60.05) can round the other way once it is turned into ms. */
export const clockOfSeconds = (sec: number, digits: 1 | 2): string => label(Math.floor(sec / 60), sec % 60, digits);
