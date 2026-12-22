/**
 * app-check.ts — what the exact tier's check of every edit's result (test/setup/app-accepts-edits.ts)
 * shares with the tests: how a test says that a document it makes is one the app would reject.
 */
export const appCheck: { rejecting?: string } = {};

/** Runs `make`, whose `applyEdits` makes a document the app would reject, for this reason: broken
 *  on purpose, or by a bug we know of. It covers the calls inside `make` and nothing else in the
 *  test, so wrap the one call. Each document made in it has to be rejected, or the test fails: the
 *  wrapper goes when the cause is fixed. Outside the exact tier it only runs `make`. */
export function expectAppRejects<T>(why: string, make: () => T extends Promise<unknown> ? never : T): T {
  appCheck.rejecting = why;
  try {
    return make();
  } finally {
    appCheck.rejecting = undefined;
  }
}
