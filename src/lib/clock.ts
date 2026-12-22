// Times as m:ss for what a command prints. The minutes are whole and the seconds are rounded after them, so a time
// just short of a minute can print as 0:60.0.

/** 91500 → "1:31.5" */
export const clockTenths = (ms: number): string =>
  `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(1).padStart(4, "0")}`;

/** 91500 → "1:31.50" */
export const clockHundredths = (ms: number): string =>
  `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(2).padStart(5, "0")}`;
