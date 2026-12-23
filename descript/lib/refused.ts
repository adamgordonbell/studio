/** An edit that was not made because of what the project holds, or what someone else did to it: nothing
 *  was written, and asking again the same way gets the same answer. Any other error is a failure. */
export class Refused extends Error {
  override name = "Refused";
}

/** What `plan` makes; an error of its own is a refusal. */
export function orRefused<T>(plan: () => T): T {
  try {
    return plan();
  } catch (e) {
    throw e instanceof Refused ? e : new Refused((e as Error).message);
  }
}
