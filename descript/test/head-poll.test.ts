/**
 * head-poll.test.ts — the self-vs-foreign decision (plan criterion 4).
 *
 * The poll's whole risk is false positives: every FST edit moves the head, so a decision
 * that can't tell our own commit from someone else's fires constantly and trains the user
 * to dismiss the alarm. These cases are the ones the timer can't exercise without a live
 * project.
 */

import { describe, it, expect } from "vitest";
import { shouldReportForeignHead, type HeadPollState } from "../lib/fst/head-poll.js";
import { StaleBaseError, isStaleBaseError } from "../lib/transport/projects.js";

const state = (over: Partial<HeadPollState> = {}): HeadPollState => ({
  liveHeadRef: "abc",
  knownHeadRef: "abc",
  inflightWrites: 0,
  pendingPersists: 0,
  alreadyReported: false,
  ...over,
});

describe("shouldReportForeignHead", () => {
  it("says nothing while the head matches", () => {
    expect(shouldReportForeignHead(state())).toBe(false);
  });

  it("reports a head that moved with nothing of ours in flight", () => {
    expect(shouldReportForeignHead(state({ liveHeadRef: "foreign" }))).toBe(true);
  });

  it("stays silent while one of our own writes is in flight", () => {
    // The write may already have POSTed; the head we just read could be its ref.
    expect(shouldReportForeignHead(state({ liveHeadRef: "ours-maybe", inflightWrites: 1 }))).toBe(false);
  });

  it("stays silent while a persist has not yet landed", () => {
    // Same shape one layer down: applied in memory, POSTed, knownHeadRef not yet advanced.
    expect(shouldReportForeignHead(state({ liveHeadRef: "ours-maybe", pendingPersists: 1 }))).toBe(false);
  });

  it("stays silent when the read answers for the head we held at send time", () => {
    // Our own persist landed while the sparse_graph read was in flight: known advanced
    // abc → ours2, pending went back to 0, but the answer still says abc (2026-10-23).
    expect(shouldReportForeignHead(state({ liveHeadRef: "abc", knownHeadRef: "ours2", knownHeadRefAtSend: "abc" }))).toBe(false);
  });

  it("stays silent when a persist was pending at send time", () => {
    expect(shouldReportForeignHead(state({ liveHeadRef: "foreign", pendingPersistsAtSend: 1 }))).toBe(false);
  });

  it("still reports a head that matches neither the send-time nor the current head", () => {
    expect(shouldReportForeignHead(state({ liveHeadRef: "foreign", knownHeadRef: "ours2", knownHeadRefAtSend: "abc" }))).toBe(true);
  });

  it("does not re-report a divergence already announced", () => {
    // Re-broadcasting turns the blocking modal into a loop.
    expect(shouldReportForeignHead(state({ liveHeadRef: "foreign", alreadyReported: true }))).toBe(false);
  });

  it("does not guess when the read itself failed", () => {
    expect(shouldReportForeignHead(state({ liveHeadRef: undefined }))).toBe(false);
  });

  it("still reports once the in-flight work drains and the head is genuinely foreign", () => {
    const busy = state({ liveHeadRef: "foreign", inflightWrites: 1, pendingPersists: 2 });
    expect(shouldReportForeignHead(busy)).toBe(false);
    expect(shouldReportForeignHead({ ...busy, inflightWrites: 0, pendingPersists: 0 })).toBe(true);
  });
});

/**
 * The persist path has to tell a stale-base refusal apart from every other save failure: only
 * that one is proof the project moved, and only that one should raise the reload modal. It used
 * to be an untagged Error, so the only way to recognise it was matching the message text —
 * wording written for a human reading a banner.
 */
describe("isStaleBaseError", () => {
  const stale = () => new StaleBaseError("Stale base: …", "aaaaaaaaaaaa", "bbbbbbbbbbbb");

  it("recognises the pre-flight refusal", () => {
    expect(isStaleBaseError(stale())).toBe(true);
  });

  it("carries both heads, so the caller can report which way it moved", () => {
    expect(stale().baseHeadRef).toBe("aaaaaaaaaaaa");
    expect(stale().liveHeadRef).toBe("bbbbbbbbbbbb");
  });

  it("does not claim ordinary persist failures", () => {
    // A network blip must NOT raise "the project changed in Descript" — that modal's only exit
    // is a reload, so a false positive costs the session's undo stack.
    expect(isStaleBaseError(new Error("socket hang up"))).toBe(false);
    expect(isStaleBaseError(new Error("No differences between original and edited document"))).toBe(false);
  });

  it("survives a duplicated module identity", () => {
    // tsx/esbuild can hand back a second copy of a module, giving the class a second identity;
    // `instanceof` alone would then silently stop recognising it and the modal would vanish.
    const twin = new Error("Stale base: …");
    twin.name = "StaleBaseError";
    expect(isStaleBaseError(twin)).toBe(true);
  });

  it("does not claim non-errors", () => {
    expect(isStaleBaseError(undefined)).toBe(false);
    expect(isStaleBaseError("Stale base: …")).toBe(false);
  });
});
