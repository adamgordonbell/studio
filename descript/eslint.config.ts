import tseslint from "typescript-eslint";
import studio from "./eslint-rules";

/** What a widget may import beside lib/: the leaf modules, never another widget, main or edits-controller. */
const WIDGET_LEAVES = [
  "store", "time", "registry", "dom", "util", "hint", "api", "mount", "keymap", "page-sync", "click-guard", "trim-drag", "space-drag", "edge-keys", "wheel-zoom",
  "peaks", "paint", "layers", "lane-geometry", "marker-lane", "tile-painter", "label-painter",
  "fold-frame", "fold-paint", "source-frame", "source-paint", "marquee-drag", "transport-tick",
  "aud-policy", "preview-player", "preview-schedule", "reality-schedule", "reality-buffers", "reality-render", "room-under", "music-audio", "music-schedule", "music-strip", "speaker-sign", "music-frame", "music-paint", "audio-store", "audio-fill", "stutters",
];
const SOURCE = ["lib/**/*.ts", "cli/**/*.ts", "client/**/*.ts"];

/** Where a number may be said to be on a clock (studio/mint-clock). A file that no longer does comes off. */
const CLOCK_EDGES = [
  "lib/clock-types.ts",
  // read from outside: a request, a flag, a stored or a computed file
  "cli/create-project.ts", "cli/fst/read-routes.ts", "lib/insert-words.ts", "cli/questions.ts", "lib/fst/read-body.ts", "lib/fst/commands/read-deed.ts",
  "lib/audio/resolve-energy.ts", "lib/music-beds.ts", "lib/fst/music-view.ts",
  // a finding's or a row's span, whose clock is a tag beside it (lib/lint/finding-span.ts)
  "lib/lint/finding-span.ts", "lib/audio/sequence-of.ts", "lib/fst/{action-log,finding-id,finding-stamp,panel-rows,row-span,row-state,silence-preview,write-record}.ts",
  // measured in the sound: a frame of a level, a rendered buffer, an edge found in it
  "cli/edge-sources.ts", "lib/audio/{speed-silence,trim-silence}.ts", "lib/build/place-edges.ts", "lib/filler-detect.ts",
  "lib/remove-continuers.ts", "lib/remove-continuers-edits.ts", "lib/spread-edits.ts",
  // a time moved from one clock to the other by a shift
  "lib/label-lift.ts", "lib/resolve-formatted-words.ts", "lib/sequence-words.ts",
  // still to do: plain numbers passed between functions on one side of the marker
  "cli/fst/audio-windows.ts", "cli/problems.ts", "lib/lint/pauses.ts", "lib/lint/rules/*.ts",
  "client/{edits-controller,main,music-frame,transport-tick}.ts", "client/widgets/{fold,marquee,source-lane,transport}.ts",
];

export default tseslint.config(
  { ignores: ["reference/**", "client/dist/**"] },   // client/dist holds the built app.js bundle, not source
  { files: ["lib/**/*.ts", "cli/**/*.ts", "test/**/*.ts", "scripts/**/*.ts", "client/**/*.ts"] },
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
    },
  },
  // Type information for the type-aware rules below. Two TypeScript programs: the root one covers
  // lib/, cli/, test/ and scripts/; client/ has its own (DOM libs) in client/tsconfig.check.json.
  {
    files: ["lib/**/*.ts", "cli/**/*.ts", "test/**/*.ts", "scripts/**/*.ts"],
    languageOptions: { parserOptions: { project: ["./tsconfig.json"], tsconfigRootDir: import.meta.dirname } },
  },
  {
    files: ["client/**/*.ts"],
    languageOptions: { parserOptions: { project: ["./client/tsconfig.check.json"], tsconfigRootDir: import.meta.dirname } },
  },
  {
    files: ["lib/**/*.ts", "cli/**/*.ts", "client/**/*.ts"],
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-base-to-string": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/no-unnecessary-type-assertion": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/restrict-plus-operands": "error",
      "@typescript-eslint/restrict-template-expressions": "error",
    },
  },
  // No `!`: a type that says what is there (AudioTau, ViewSegment by kind, RecordingSpec), a check that
  // keeps what it found, or `must` / `mustGet` (lib/maps.ts), which say what was missing.
  {
    files: SOURCE,
    ignores: ["lib/fst/action-log.ts", "lib/fst/row-list.ts"],   // the last 7: a spec's offset and duration, a row's tauId
    rules: { "@typescript-eslint/no-non-null-assertion": "error" },
  },
  // An unawaited promise in a test is a test that can pass wrongly.
  {
    files: ["test/**/*.ts", "scripts/**/*.ts"],
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
    },
  },
  // Our own rules (eslint-rules.ts); `ignores` is where each thing belongs.
  { plugins: { studio } },
  {
    files: SOURCE,
    ignores: [
      "lib/text-layer.ts", "lib/resolve-project.ts", "lib/store/clip-text.ts",
      "lib/resolve-formatted-words.ts", "lib/comp-words.ts", "lib/clean-into-descript.ts", "lib/recording-words.ts",
    ],
    rules: { "studio/mint-words": "error" },
  },
  { files: SOURCE, ignores: ["lib/text-layer.ts", "lib/resolve-project.ts", "lib/store/clip-text.ts"], rules: { "studio/mint-raw-words": "error" } },
  { files: SOURCE, ignores: ["lib/text-layer.ts", "lib/comp-words.ts"], rules: { "studio/mint-comp-words": "error" } },
  { files: SOURCE, ignores: ["lib/text-layer.ts"], rules: { "studio/cast-words": "error" } },
  { files: SOURCE, ignores: CLOCK_EDGES, rules: { "studio/mint-clock": "error" } },
  { files: SOURCE, ignores: ["lib/clock-types.ts", "lib/coordinate-clock.ts"], rules: { "studio/cast-clock": "error" } },
  { files: [...SOURCE, "test/**/*.ts"], ignores: ["lib/recording-words.ts"], rules: { "studio/set-track-words-literal": "error" } },
  { files: SOURCE, ignores: ["lib/resolve-formatted-words.ts"], rules: { "studio/app-energy-layout": "error" } },
  // code that serves more than one text layer says which at the call; none is left marked as undecided
  { files: SOURCE, rules: { "no-warning-comments": ["error", { terms: ["text-layer: undecided"], location: "anywhere" }] } },
  { files: ["cli/**/*.ts", "client/**/*.ts", "test/**/*.ts"], rules: { "studio/legacy-client": "error" } },
  { files: ["cli/fst-html.ts"], rules: { "max-lines": ["error", 399] } },   // the page's shell only: the page is client/
  { files: ["cli/**/*.ts"], rules: { "studio/undo-handoff": "error", "studio/relint-all-rules": "error", "studio/raw-number": "error" } },
  { files: ["cli/*.ts"], ignores: ["cli/typed-path.ts"], rules: { "studio/typed-path": "error" } },
  { files: ["cli/**/*.ts"], rules: { "studio/names-before-gate": "error" } },
  { files: ["cli/**/*.ts"], ignores: ["cli/open-live.ts", "cli/return-gate.ts"], rules: { "studio/gate-by-open-live": "error" } },
  { files: SOURCE, rules: { "studio/rounded-key": "error" } },
  { files: ["test/**/*.ts"], rules: { "studio/skip-says-why": "error" } },
  // Audio concern: cannot import transport, text, build, or descript-api
  {
    files: ["lib/audio/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["../transport/*", "../text/*", "../build/*", "../descript-api*"],
          message: "Audio files cannot import transport, text, build, or descript-api modules.",
        }],
      }],
    },
  },
  // Text/LLM concern: cannot import transport, audio, build, descript-api, or document model
  {
    files: ["lib/text/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["../transport/*", "../audio/*", "../build/*", "../descript-api*",
                  "../types*", "../doc-helpers*", "../resolve-project*", "../store/*", "../script*"],
          message: "Text-layer files cannot import transport, audio, build, or document model modules.",
        }],
      }],
    },
  },
  // Build concern: cannot import transport or descript-api
  {
    files: ["lib/build/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["../transport/*", "../descript-api*", "../audio/*", "../text/*"],
          message: "Build files cannot import transport, audio, or text modules directly.",
        }],
      }],
    },
  },
  // Store layer boundary: operation/bridge files must use ProjectStore, not transport
  {
    files: [
      "lib/remove-continuers*.ts",
      "lib/remove-fillers*.ts",
      "lib/redact-bleeds*.ts",
      "lib/apply-strikes*.ts",
      "lib/paragraphize*.ts",
      "lib/clean-transcript*.ts",
      "lib/remove-retakes*.ts",
      "lib/apply-effects*.ts",
      "lib/create-composition*.ts",
      "lib/copy-composition*.ts",
    ],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["./transport/*", "./transport"],
          message: "Operation files must use ProjectStore, not transport directly.",
        }],
      }],
    },
  },
  // Store internals: only project-store.ts may import transport
  {
    files: ["lib/store/**/*.ts"],
    ignores: ["lib/store/project-store.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["../transport/*", "../transport"],
          message: "Only project-store.ts may import transport. Other store files must be pure.",
        }],
      }],
    },
  },
  // A lint rule's file is the rule and what only it needs. What an edit or a route shares with it has a
  // home in lib/, so a rule can change without an edit changing with it. (The typescript-eslint rule of
  // the same name: a second block with the plain one would replace a folder's own above.)
  {
    files: SOURCE,
    ignores: [
      "lib/lint/**",
      // The list can only shrink. The first five run a rule, or its scan, as their own detector:
      // what they edit is what it finds.
      "lib/redact-bleeds-edits.ts", // tauCutSoundRule
      "lib/resolve-slivers-edits.ts", // computeSlivers
      "lib/spread-crosstalk-edits.ts", // tauCrosstalkRule
      "lib/spread-tight-seam-edits.ts", // computeTightSeams
      "lib/add-sequence.ts", // scanSpeakerChangeBreaks, stripEdit
      "lib/remove-continuers.ts", // turnReach, clearsGuard and two thresholds of tau-crosstalk's turn test
    ],
    rules: {
      "@typescript-eslint/no-restricted-imports": ["error", {
        patterns: [{
          group: ["**/lint/rules/*"],
          message: "Only lib/lint imports a rule's file. Move what you need out of the rule into lib/, or take the findings from runLint (lib/lint/index.ts).",
        }],
      }],
    },
  },
  // Who may write a media's word list (`storeWords`; the fields are readonly in lib/types.ts, so an
  // assignment through any name does not compile). docs/validity-and-drift.md has why.
  {
    files: SOURCE,
    ignores: [
      "lib/store/sequence-alignment.ts",      // a sequence's words, rolled up
      "lib/store/stored-around.ts",           // an undo: the runs a rebuild cannot make again
      "lib/sequence-words.ts",                // an undo: stored words put back exactly
      "lib/store/handlers/track-text.ts",     // the track edit
      "lib/arrived-recording.ts",             // a new recording's, when it arrives with its words
      "lib/restore-words.ts",                 // a recording's words from a backup
    ],
    rules: { "studio/store-words": "error" },
  },
  // ── FST web client (client/) — mechanical enforcement of the module-split architecture ──────
  // (module-split ground rules). The command registry is the one cross-feature
  // seam; these blocks make the "widgets never import each other / main is the entry / util is a
  // pure leaf" rules ERRORS, not conventions.
  //
  // no-unused-vars stays warn (inherited) but with caughtErrors off — the verbatim bodies use bare
  // `catch(e){}` / `catch(_){}` throughout.
  {
    files: ["client/**/*.ts"],
    rules: {
      // The verbatim-moved bodies lean on the `cond && sideEffectCall()` short-circuit idiom
      // (e.g. media.audio && media.audio.pause()) throughout — deliberate conditional calls, not
      // dead expressions. Off for client only, for that verbatim style.
      "@typescript-eslint/no-unused-expressions": "off",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", caughtErrors: "none" }],
    },
  },
  // A request body has one type (lib/fst/routes.ts), which the server reads it by. What builds a body by
  // hand, or reads one back through a cast, is not told when that type changes.
  {
    files: ["client/**/*.ts"],
    ignores: ["client/api.ts"],
    rules: {
      "no-restricted-syntax": ["error", {
        selector: "CallExpression[callee.name='fetch'] Property[key.name='body']",
        message: "Post through apiPost (client/api.ts), whose body is the route's type.",
      }],
    },
  },
  // What an exit code means is said in one table.
  {
    files: ["cli/**/*.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...["CallExpression[callee.object.name='process'][callee.property.name='exit']", "AssignmentExpression[left.object.name='process'][left.property.name='exitCode']"]
        .flatMap((of) => [`${of} > Literal`, `${of} > ConditionalExpression > Literal`])
        .map((selector) => ({ selector, message: "Name the code: EXIT.refused, EXIT.error, … (cli/exit.ts)." }))],
    },
  },
  {
    files: ["test/**/*.spec.ts"],
    rules: {
      "no-restricted-syntax": ["error", {
        selector: "CallExpression[callee.property.name=/^postData/]",
        message: "Read a request's body with nextBody or sentBody (test/fst-e2e-helpers.ts), which give it the route's type.",
      }, {
        selector: "CallExpression[callee.property.name='post'][arguments.0.value=/^\\/(edit|undo|redo|ignore|unignore|marks)/]",
        message: "Post with postBody (test/fst-e2e-helpers.ts), whose body is the route's type.",
      }],
    },
  },
  // Nobody imports main.ts — it is the boot entry (esbuild's single entryPoint) — and only main.ts
  // imports a widget or edits-controller. Applies to every client file except main.ts itself. (The widgets/util/edits blocks below RESTATE this pattern:
  // no-restricted-imports does not merge across flat-config blocks — the last matching block wins,
  // so each more-specific block must carry the full pattern set for the files it targets.)
  {
    files: ["client/**/*.ts"],
    ignores: ["client/main.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["./main.js", "./main", "../main.js", "../main"],
          message: "Nothing imports main.ts — it is the boot entry. Depend on a leaf module or dispatch through the command table (exec).",
        }, {
          group: ["**/widgets/*", "**/edits-controller.js", "**/edits-controller"],
          message: "Only main.ts imports a widget or edits-controller. Dispatch through the command table (exec).",
        }],
      }],
    },
  },
  // Widgets never import each other, main.ts, or edits-controller. Cross-feature calls go through
  // commands (exec("problems.next")) or shared store slices — the one sanctioned shared surface
  // beyond that is the drawSrc Ctx handle passed at mount.
  {
    files: ["client/widgets/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          {
            group: ["./*", "../widgets/*"],
            message: "Widgets never import another widget — cross-feature calls go through commands (exec) or shared store slices.",
          },
          {
            regex: `^\\.\\./(?!\\.\\./lib/|(${WIDGET_LEAVES.join("|")})\\.js$)`,
            message: "A widget imports the leaf modules and lib/ only: never main.ts (the entry) or edits-controller — dispatch edits through the command table (exec). A new leaf goes in WIDGET_LEAVES.",
          },
        ],
      }],
    },
  },
  // edits-controller is widget-neutral (no DOM lane of its own). It must not import any widget or
  // main.ts — any surface invokes an edit through the command table, which is what keeps the table
  // honest. (It legitimately imports the leaves store/apply/time/peaks/util + lib/.)
  {
    files: ["client/edits-controller.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          {
            group: ["./widgets/*"],
            message: "edits-controller is widget-neutral — never import a widget; surfaces invoke edits through the command table (exec).",
          },
          {
            group: ["./main.js", "./main"],
            message: "Nothing imports main.ts — it is the boot entry.",
          },
        ],
      }],
    },
  },
  // util.ts is the pure DOM-free leaf: it imports NOTHING (type-only imports allowed if ever needed).
  // Keeping it dependency-free is what lets every widget import it without dragging in a graph.
  {
    files: ["client/util.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["*"],
          allowTypeImports: true,
          message: "util.ts is the pure leaf (DOM-free formatters) — it imports nothing. Keep it dependency-free.",
        }],
      }],
    },
  },
  // CLI scripts should use ProjectStore, not transport directly
  {
    files: ["cli/**/*.ts"],
    ignores: [
      "cli/shared.ts",
      "cli/clone-project.ts",
      "cli/create-backup.ts",
      "cli/import-with-commits.ts",
      "cli/create-project.ts",
      "cli/validate-project.ts",
      "cli/info-project.ts",
      "cli/export-edits.ts",
      "cli/pull-take.ts",
      "cli/sync-motion.ts",
      "cli/pull-sources.ts",
      "cli/lint-project.ts",
      "cli/check-episode.ts", // reads the project as stored (pre-clamp), as lint does
      "cli/sync-episode.ts", // the same read
      "cli/settle.ts", // the same read, and what sync, pull and check each read again
      "cli/pull-draft.ts", // the same read
      "cli/pin-repeats.ts", // the same read
      "cli/fst/server.ts", // reads the project id it is given
      "cli/fst/saver.ts", // the delta it saves, and whether a refused save lost a race
      "cli/fst/session.ts", // the type of a merge warning
      "cli/fst-save-check.ts", // the save's own delta (lib/transport/fst-differ.ts), checked before it is sent
      "cli/fst-save-checker.ts", // the same delta, applied in the worker
      "cli/fst/shadow.ts", // the change an edit made, sent to its worker
      "cli/fst/shadow-asks.ts", // the same delta, applied there
      "cli/fst-backend.ts", // the one place fst-serve reaches Descript (load, commit, audio, head, list)
      "cli/export.ts", // official-API publish client (lib/transport/public-api.ts) — a transport, not a doc operation
    ],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["../lib/transport/*", "../lib/transport", "../../lib/transport/*", "../../lib/transport"],
          message: "CLI scripts should use ProjectStore, not transport directly. If this is a transport-level script, add it to the exceptions in eslint.config.ts.",
        }],
      }],
    },
  },
);
