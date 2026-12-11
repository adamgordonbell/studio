# Fixtures

Things that exist to exercise one engine feature. They are tests, not examples of how to make a video: `examples/` is for those.
A fixture that is a project (a folder with `studio.yaml`) compiles in the pre-commit check alongside the examples, and every command takes its name the same way (`just motion still 3 <name>`). None ships at the moment: the footage the feature fixtures were built on is not public, so they live outside the repo as ordinary projects.

`deck-capture/` is not a project: it is a five-slide deck (a click, a fade, a component in a component, a hidden slide, a region that moves, over content, a run-time component) that `just test-deck` builds and captures (`tests/deck-capture.test.ts`). `reference/` holds the frames it compares against; `just test-deck --update` rewrites them.
