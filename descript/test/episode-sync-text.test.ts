/** sync-text — a sequence text change carried into the transcript file and a draft cut from it. */
import { describe, it, expect } from "vitest";
import { syncText } from "../lib/episode/sync-text.js";
import { legalCut } from "../lib/episode/legal-cut.js";
import { oneSource } from "../lib/episode/sources.js";

const md = (...lines: string[]) => lines.join("\n\n") + "\n";

const OLD = md(
  "## AA Opening",
  "> adam: So the first thing we did was write every rule down by hand, all of them.",
  "> don: That sounds different from what people do today, honestly.",
  "> adam: It was. And then the second thing we did was throw every one of those rules away, and it got better.",
  "## BB Later",
  "> don: You threw the whole thing out after all of that work?",
  "> adam: We did, and nobody on the team argued about it for long.",
);

describe("syncText", () => {
  it("does nothing when the sequence and the transcript say the same thing", () => {
    const draft = md("> adam: write every rule down by hand");
    const r = syncText(OLD, OLD.replace("## AA Opening\n\n", "").replace("## BB Later\n\n", ""), draft);
    expect(r.differences).toBe(0);
    expect(r.transcript).toBe(OLD);
    expect(r.draft).toBe(draft);
  });

  it("swaps only the touched transcript line; headings and every other line stay byte for byte", () => {
    // a spread brought don's "Wow." back, in the middle of adam's third line
    const seq = md(
      "> adam: So the first thing we did was write every rule down by hand, all of them.",
      "> don: That sounds different from what people do today, honestly.",
      "> adam: It was. And then the second thing we did was throw every one of those rules away,",
      "> don: Wow.",
      "> adam: and it got better.",
      "> don: You threw the whole thing out after all of that work?",
      "> adam: We did, and nobody on the team argued about it for long.",
    );
    const r = syncText(OLD, seq);
    expect(r.transcript).toBe(
      OLD.replace(
        "> adam: It was. And then the second thing we did was throw every one of those rules away, and it got better.",
        "> adam: It was. And then the second thing we did was throw every one of those rules away,\n\n> don: Wow.\n\n> adam: and it got better.",
      ),
    );
    expect(r.transcriptChanges).toHaveLength(1);
    expect(syncText(r.transcript, seq).differences).toBe(0);
  });

  const SPLIT = md(
    "> adam: So the first thing we did was write every rule down by hand, all of them.",
    "> don: That sounds different from what people do today, honestly.",
    "> adam: It was. And then the second thing we did was throw every one of those rules away,",
    "> don: Wow.",
    "> adam: and it got better.",
    "> don: You threw the whole thing out after all of that work?",
    "> adam: We did, and nobody on the team argued about it for long.",
  );

  it("a draft piece the change falls inside is re-cut: it becomes the three lines the transcript now has", () => {
    const draft = md(
      "## Cold open",
      "> don: You threw the whole thing out after all of that work?",
      "> adam: the second thing we did was throw every one of those rules away, and it got better.",
      "Narration between.",
      "> adam: nobody on the team argued",
    );
    const r = syncText(OLD, SPLIT, draft);
    expect(r.draft).toBe(
      md(
        "## Cold open",
        "> don: You threw the whole thing out after all of that work?",
        "> adam: the second thing we did was throw every one of those rules away,",
        "> don: Wow.",
        "> adam: and it got better.",
        "Narration between.",
        "> adam: nobody on the team argued",
      ),
    );
    expect(r.draftChanges.map((c) => c.line)).toEqual([5]);
    expect(r.edges).toEqual([]);
  });

  it("a piece that ends where the new words begin is left alone, and the words are reported as an edge", () => {
    const draft = md("> adam: And then the second thing we did was throw every one of those rules away,", "> adam: and it got better.");
    const r = syncText(OLD, SPLIT, draft);
    expect(r.draft).toBe(draft);
    expect(r.draftChanges).toEqual([]);
    expect(r.edges.map((e) => [e.line, e.note])).toEqual([
      [1, "just after it, the transcript now has: wow (don)"],
      [3, "just before it, the transcript now has: wow (don)"],
    ]);
  });

  it("a piece in a part the change does not touch is untouched, joins and all", () => {
    const draft = md("> adam: write every rule down ... all of them.", "> adam: We did, ... nobody on the team argued about it for long.");
    expect(syncText(OLD, SPLIT, draft).draft).toBe(draft);
  });

  it("in a joined line, only the touched piece is re-cut; the pieces around it keep their joins", () => {
    const draft = md("> adam: It was. ... throw every one of those rules away, and it got better. ... {@1:02.5}".replace(" ... {@1:02.5}", " {@1:02.5}"));
    const r = syncText(OLD, SPLIT, draft);
    expect(r.draft).toBe(md("> adam: It was. ... throw every one of those rules away, {@1:02.5}", "> don: Wow.", "> adam: and it got better."));
  });

  it("words that changed inside a piece are replaced in it (a re-attributed, reworded stretch)", () => {
    const seq = OLD.replace("## AA Opening\n\n", "").replace("## BB Later\n\n", "").replace("That sounds different from what people do today, honestly.", "That sounds very different from what people do now, honestly.");
    const draft = md("> don: sounds different from what people do today, honestly.");
    const r = syncText(OLD, seq, draft);
    expect(r.draft).toBe(md("> don: sounds very different from what people do now, honestly."));
  });

  it.each([
    ["a word of it corrected", "all of them.", "all of those.", "> adam: rule down by hand, all of those. It was. And then the second"],
    ["two words of it made one", "It was. And then", "It was. Andthen", "> adam: rule down by hand, all of them. It was. Andthen the second"],
    ["words that are not its own", "what people do today", "what people did today", undefined],
  ])("a piece that runs on past what another speaker says in between: %s", (_, from, to, line) => {
    const draft = md("> adam: rule down by hand, all of them. It was. And then the second"), seq = OLD.replace(/^## .*\n\n/gm, "").replace(from, to);
    const r = syncText(OLD, seq, draft);
    expect(r.draft).toBe(line === undefined ? draft : md(line));
    expect(legalCut(r.draft!, oneSource(r.transcript)).ok).toBe(true);
  });

  it("a short piece whose words moved a little (the spread put them after the other speaker's phrase) stays as written", () => {
    const old = md("> adam: I think the answer is going to be", "> don: No way.", "> adam: forty two, and that is the whole joke.");
    const seq = md("> adam: I think the answer is going to be forty two, and that is the whole joke.", "> don: No way.");
    const draft = md("> adam: I think the answer is going to be", "> don: No way.", "> adam: forty two, and that is the whole joke.");
    const r = syncText(old, seq, draft);
    expect(r.transcript).toBe(seq);
    expect(r.gone).toEqual([]);
    // every line is still a cut of the new transcript
    for (const l of r.draft!.split("\n").filter((x) => x.startsWith(">"))) expect(seq).toContain(l.replace(/^> \w+: /, ""));
  });

  const MUTE_OLD = md("> adam: I think the answer is going to be", "> don: No way.", "> adam: forty two, and that is the whole joke.");
  const MUTE_SEQ = md("> adam: I think the answer is going to be forty two, and that is the whole joke.");

  it("a line whose words were muted out of the sequence leaves the draft, and is reported", () => {
    const draft = md("## Scene", "> adam: the answer is going to be", "> don: No way.", "> adam: that is the whole joke.");
    const r = syncText(MUTE_OLD, MUTE_SEQ, draft);
    expect(r.draft).toBe(md("## Scene", "> adam: the answer is going to be", "> adam: that is the whole joke."));
    expect(r.gone.map((g) => [g.line, g.piece])).toEqual([[5, "No way."]]);
  });

  it("a muted piece inside a joined line leaves; the rest of the line stays", () => {
    const old = md("> don: Sure. I mean, that part I get, honestly.", "> don: Yeah.", "> don: But the second half lost me completely.");
    const seq = md("> don: Sure. I mean, that part I get, honestly.", "> don: But the second half lost me completely.");
    const draft = md("> don: that part I get, honestly. ... Yeah. ... But the second half lost me");
    const r = syncText(old, seq, draft);
    expect(r.draft).toBe(md("> don: that part I get, honestly. ... But the second half lost me"));
  });

  it("muted words inside a piece are dropped from it", () => {
    const old = md("> adam: So we tried it, um, you know, three separate times before it worked.");
    const seq = md("> adam: So we tried it, three separate times before it worked.");
    const r = syncText(old, seq, md("> adam: we tried it, um, you know, three separate times"));
    expect(r.draft).toBe(md("> adam: we tried it, three separate times"));
  });
});

describe("syncText: edges inside a replaced stretch, comments, long moves (found by the sandbox attack)", () => {
  const line = (spk: string, n: number, from = 0) => `> ${spk}: ${Array.from({ length: n }, (_, i) => `w${from + i}`).join(" ")}`;

  it("a relabelled line: each piece keeps its own words, not the whole line", () => {
    const old = [`> adam: before it`, "", line("don", 30), "", `> adam: after it`].join("\n");
    const seq = [`> adam: before it`, "", line("adam", 30), "", `> adam: after it`].join("\n");
    const draft = [`> don: w2 w3 w4 ... w10 w11`, "", `> don: w20 w21 w22`].join("\n");
    const r = syncText(old, seq, draft);
    expect(r.draft).toBe([`> adam: w2 w3 w4 ... w10 w11`, "", `> adam: w20 w21 w22`].join("\n"));
    expect(syncText(r.transcript, seq, r.draft).draftChanges).toEqual([]);
  });

  it("a correction beside a cut does not bring the cut word back", () => {
    const old = `> adam: we need ability, um, to move fast`;
    const seq = `> adam: we need agility, hmm, to move fast`;
    const r = syncText(old, seq, `> adam: we need ability, ... to move fast`);
    expect(r.draft).toBe(`> adam: we need agility, ... to move fast`);
  });

  it("a commented-out tape line is not draft content", () => {
    const old = `> adam: one two three four`;
    const seq = `> adam: one two tree four`;
    const draft = [`<!--`, `> adam: one two three`, `-->`, `> adam: two three four`].join("\n");
    const r = syncText(old, seq, draft);
    expect(r.draft).toBe([`<!--`, `> adam: one two three`, `-->`, `> adam: two tree four`].join("\n"));
  });

  it("words that only moved a long way are kept and reported, not called muted", () => {
    const filler = line("don", 100, 1000);
    const old = [`> adam: alpha beta gamma`, "", filler].join("\n");
    const seq = [filler, "", `> adam: alpha beta gamma`].join("\n");
    const r = syncText(old, seq, `> adam: alpha beta gamma`);
    expect(r.gone).toEqual([]);
    expect(r.draft).toBe(`> adam: alpha beta gamma`);
  });
});

describe("syncText: a relabelled line that merges with its neighbours (second sandbox attack)", () => {
  it("pieces keep their own words and take the new speaker; nothing is called gone", () => {
    const old = ["> don: so anyway", "", "> adam: one two three four five six seven eight", "", "> don: and then we left"].join("\n");
    // the middle line is now don's, and the dump merges the three into one line
    const seq = "> don: so anyway one two three four five six seven eight and then we left";
    const r = syncText(old, seq, ["> don: so anyway", "", "> adam: one two ... six seven", "", "> don: and then we left"].join("\n"));
    expect(r.gone).toEqual([]);
    expect(r.draft).toBe(["> don: so anyway", "", "> don: one two ... six seven", "", "> don: and then we left"].join("\n"));
    expect(syncText(r.transcript, seq, r.draft).draftChanges).toEqual([]);
  });
});

describe("syncText reads the draft as the build does", () => {
  it("a re-cut line keeps its trims, comments and anchor byte for byte", () => {
    const draft = md("> adam: It was. ~~And then~~ the second thing we did was throw every one of those rules away, and it got better. <!-- note --> {@2:03.5}");
    const seq = OLD.replace("## AA Opening\n\n", "").replace("## BB Later\n\n", "").replace("and it got better.", "and it got much better.");
    const r = syncText(OLD, seq, draft);
    expect(r.draft).toBe(draft.replace("and it got better.", "and it got much better."));
  });

  it("a comment inside a re-cut piece goes with the piece's old text", () => {
    const draft = md("> adam: the second thing we did was throw every one <!-- note --> of those rules away, and it got better.");
    const seq = OLD.replace("## AA Opening\n\n", "").replace("## BB Later\n\n", "").replace("and it got better.", "and it got much better.");
    expect(syncText(OLD, seq, draft).draft).toBe(md("> adam: the second thing we did was throw every one of those rules away, and it got much better."));
  });

  it("struck words are cut, not words to place", () => {
    const draft = md("> adam: So the first thing ~~we did~~ was write every rule down by hand");
    const seq = OLD.replace("## AA Opening\n\n", "").replace("## BB Later\n\n", "").replace("by hand, all", "by hand, nearly all");
    const r = syncText(OLD, seq, draft);
    expect(r.unplaced).toEqual([]);
    expect(r.draft).toBe(draft);
  });

  it("a tape line inside a comment is not tape", () => {
    const draft = md("<!--\n> adam: write every rule down by hand, all of them.\n-->", "> don: That sounds different");
    const seq = OLD.replace("## AA Opening\n\n", "").replace("## BB Later\n\n", "").replace("by hand, all of them.", "by hand.");
    expect(syncText(OLD, seq, draft).draft).toBe(draft);
  });
});


describe("syncText: paragraph breaks with no word changed beside them", () => {
  // the roll-up gained (or lost) a break inside one turn; every word is as it was
  const ONE = md(
    "## AA Opening",
    "> adam: So the first thing we did was write every rule down by hand. Then we read them all out loud to each other.",
    "> don: That sounds slow.",
  );
  const TWO = md(
    "> adam: So the first thing we did was write every rule down by hand.",
    "> adam: Then we read them all out loud to each other.",
    "> don: That sounds slow.",
  );
  const legal = (draft: string, transcript: string) => legalCut(draft, oneSource(transcript)).ok;

  it("a new break: the transcript takes it, words alone would have said in step", () => {
    const r = syncText(ONE, TWO);
    expect([r.differences, r.breaks]).toEqual([0, 1]);
    expect(r.transcript).toBe(md("## AA Opening", ...TWO.trim().split("\n\n")));
    const again = syncText(r.transcript, TWO);
    expect([again.differences, again.breaks]).toEqual([0, 0]);
  });

  it("a piece spanning the new break is re-cut into one piece per line; a piece beside it is untouched", () => {
    const draft = md("> adam: write every rule down by hand. Then we read them all", "> don: That sounds slow.");
    const r = syncText(ONE, TWO, draft);
    expect(r.draft).toBe(md("> adam: write every rule down by hand.", "> adam: Then we read them all", "> don: That sounds slow."));
    expect(r.draftChanges.map((c) => c.line)).toEqual([1]);
    expect(syncText(r.transcript, TWO, r.draft).draftChanges).toEqual([]);
  });

  it("a piece that only ends at the new break, or only starts there, is left as written", () => {
    const draft = md("> adam: write every rule down by hand. ... read them all out loud");
    expect(syncText(ONE, TWO, draft).draft).toBe(draft);
  });

  it("a removed break: the lines merge in the transcript, and the draft stays as written", () => {
    const old = md("## AA Opening", ...TWO.trim().split("\n\n"));
    const draft = md("> adam: write every rule down by hand.", "> adam: Then we read them all", "> don: That sounds slow.");
    const r = syncText(old, ONE.replace("## AA Opening\n\n", ""), draft);
    expect([r.differences, r.breaks]).toEqual([0, 1]);
    expect(r.transcript).toBe(ONE);
    expect(r.draft).toBe(draft);
  });

  it("the draft is a clean cut of the new transcript, both ways", () => {
    const spanning = md("> adam: write every rule down by hand. Then we read them all", "> don: That sounds slow.");
    expect(legal(spanning, ONE)).toBe(true);
    expect(legal(spanning, TWO)).toBe(true); // a break is no part of the rule
    const added = syncText(ONE, TWO, spanning);
    expect(added.transcript).toBe(md("## AA Opening", ...TWO.trim().split("\n\n")));
    expect(legal(added.draft!, added.transcript)).toBe(true);
    const removed = syncText(added.transcript, ONE.replace("## AA Opening\n\n", ""), added.draft);
    expect(legal(removed.draft!, removed.transcript)).toBe(true);
  });
});
