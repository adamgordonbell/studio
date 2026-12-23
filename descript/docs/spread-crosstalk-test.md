# Trying `spread-crosstalk` on a fresh project

How to test the crosstalk batch on material that still has its crosstalk. What it does and why: [crosstalk-turns.md](crosstalk-turns.md).

Use a project made from the audio, not a clone of an episode: a clone has its crosstalk already spread.

1. **Create** a throwaway from one WAV per speaker. A 15-20 minute stretch, the same one from each, is enough.
   `just descript create "spread-test" --speakers Host,Guest host.wav guest.wav`
2. **Wait for the transcription**: `just descript info spread-test` until it shows word counts.
3. **Prepare the words.** The rule finds overlaps with the project's own word times; the spread places its cuts by the labels. So both are needed:
   `just descript repair-timings spread-test` (words packed into no time) and `just descript label spread-test`.
4. **Dry run**: `just descript edit spread-crosstalk spread-test --dry-run` lists each row with its direction, its price, and what was skipped and why. Expect about one row in a minute and a half of talk.
5. **Apply**: the same without `--dry-run`.
6. **Check.** The dry run again finds none but the rows it skipped. In the editor, History has a row for each spread, and each can be undone. Listen through.
7. **Delete** the project.

A new project's composition is one clip, and the cut lints skip a composition nobody has cut (`isCutComp`, `lib/cut-comp.ts`). The batch looks at it as if it were cut, so it finds rows that `descript lint` does not show yet.
