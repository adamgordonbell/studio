/**
 * app-check.ts — what the exact tier's check of every edit's result (test/setup/app-accepts-edits.ts)
 * shares with the tests: how a test says that the document it makes is one the app would reject.
 */
export const appCheck: { rejected?: string } = {};

/** This test makes a document the app would reject, for this reason. It fails if it does not, so
 *  the call goes when the cause is fixed. */
export function expectAppRejects(why: string): void {
  appCheck.rejected = why;
}
