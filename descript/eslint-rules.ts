/**
 * eslint-rules.ts — our own lint rules (eslint.config.ts says which files each holds in). Each is a
 * thing that must not appear, as a selector: one rule apiece, because `no-restricted-syntax` is one
 * list a file and a later config block replaces it.
 */
import type { Rule } from "eslint";

const never = (selector: string, message: string): Rule.RuleModule => ({
  meta: { type: "problem", schema: [] },
  create: (context) => ({ [selector]: (node: Rule.Node) => context.report({ node, message }) }),
});

/** `as TrackWord`, `as TrackWord[]`, and the outer half of `as unknown as TrackWord` */
const LAYERED = "TSTypeReference[typeName.name=/^((Raw|Track|Seq|Comp)Word|RefWords)$/]";
const calls = (names: string): string => `CallExpression[callee.name=/^as(${names})Words$/]`;
const MINTED = "A mint claims which layer words are on and nobody checks it (lib/text-layer.ts): it belongs where words first get a layer. Take typed words, or use a converter.";

/** `as SeqT`, `as SeqT[]`, and the outer half of `as unknown as SeqT` */
const CLOCK = "TSTypeReference[typeName.name=/^((Track|Seq|Comp|Ref)T|Clocked)$/]";
/** A number written out (`asSeq(0)`, `asSeq(-Infinity)`) is on whichever clock the code says. */
const WRITTEN = "[arguments.0.type=/^(Literal|UnaryExpression)$/], [arguments.0.name='Infinity']";

/** What finds a typed name in a project, or refuses it. */
const LOOKS_UP = "/^(compositionOrExit|sequenceOrExit|compositionForOps|requireComposition|soleComposition|resolveSequenceScope|resolveEditScope|pickVoice|findTrack|findOneSequence|planAddSequenceFrom|planDeleteSequence|planCompEdits|planPatchWord)$/";

export default {
  rules: {
    "mint-clock": never(`CallExpression[callee.name=/^as(Track|Seq|Comp|Ref)$/]:not(${WRITTEN})`, "This claims which clock a number is on and nobody checks it (lib/clock-types.ts): it belongs where a time is first read. Take a typed time, move it with plus/earlier/later/between, or convert it (lib/coordinate-clock.ts, lib/audio/track-clock.ts)."),
    "cast-clock": never(`TSAsExpression > ${CLOCK}, TSAsExpression > TSArrayType > ${CLOCK}`, "A cast to a clock goes around the markers (lib/clock-types.ts), so neither lint nor check:clocks sees it."),
    "mint-words": never(calls("Raw|Track|Seq|Comp"), MINTED),
    "mint-raw-words": never(calls("Raw"), `Raw words come only from reading the document. ${MINTED}`),
    "mint-comp-words": never(calls("Comp"), `Composition words come only from lib/comp-words.ts. ${MINTED}`),
    "cast-words": never(`TSAsExpression > ${LAYERED}, TSAsExpression > TSArrayType > ${LAYERED}`, "A cast to a layer type goes around the check (lib/text-layer.ts)."),
    "set-track-words-literal": never("ObjectExpression[properties.length>1] > Property[key.name='type'][value.value='setTrackWords']", "Build it with setTrackWordsEdit (lib/recording-words.ts): under `as Edit` a literal lets any word list through."),
    "app-energy-layout": never("Literal[value='app-truncating']", "The app's truncating layout is for tests of app-written fixtures. A roll-up a tool writes is ours (lib/resolve-formatted-words.ts, EnergyLayout)."),
    "legacy-client": never("Identifier[name='DERIVE_LOCAL'], Literal[value=/^\\u002Fsegments|ui=legacy/], TemplateElement[value.raw=/^\\u002Fsegments|ui=legacy/]", "Part of the string-built client, which is deleted."),
    // Undo is for the session; what lasts is the action log (docs/edit-history-design.md). A stack
    // handed to the next server run looked durable and was not, and a redo stack was cleared from
    // under itself: redo is the newest live undo row, off the log.
    "undo-handoff": never("Identifier[name=/redoStacks|applyRedo|UndoHandoff|handoffFile|HANDOFF_DEPTH|deltaFromAbove/], Literal[value=/clear-redo|undo\\.json\\.gz/], TemplateElement[value.raw=/clear-redo|undo\\.json\\.gz/]", "No undo stack outlives the server, and there is no redo stack: History is the record that lasts (docs/edit-history-design.md)."),
    "raw-number": never(
      "CallExpression[callee.name=/^parse(Int|Float)$/], CallExpression[callee.object.name='Number'][callee.property.name=/^parse/], CallExpression[callee.name='Number'] MemberExpression[object.name=/^(options|opts|args|argv)$/], UnaryExpression[operator='+'] > MemberExpression[object.name=/^(options|opts|args|argv)$/]",
      "A number someone typed is read with numFlag or readNumber (cli/flags.ts), a query's with x.number (cli/fst/reply.ts): both refuse what is not one. parseFloat reads \"3x\" as 3 and a typo as NaN, which passed as \"no limit\" and saved a whole build.",
    ),
    "rounded-key": never(
      [":matches(VariableDeclarator[id.name=/key$/i], FunctionDeclaration[id.name=/key$/i])", "CallExpression[callee.property.name=/^(get|has|set|add)$/] > .arguments"]
        .map((where) => `${where} CallExpression[callee.property.name='toFixed']`).join(", "),
      "One instant worked out by two sums can round two ways, and then its key is not found. Look a time up near itself: TimeIndex (lib/time-index.ts), WordMap (lib/store/stored-word.ts).",
    ),
    "store-words": never("CallExpression[callee.name='storeWords']", "A word list written alone leaves the clips' text and the sequence's words saying something else. Use a setTrackWords edit, or rebuildSequenceFromTracks (lib/store/sequence-alignment.ts). See docs/validity-and-drift.md."),
    "gate-by-open-live": never("Identifier[name='returnGateBeforeEdit']", "Open the project with openLive (cli/open-live.ts): the return gate can save a reset, so it is asked only once what the command line names is found in the project."),
    "names-before-gate": never(
      `:matches(VariableDeclaration, ExpressionStatement):has(CallExpression[callee.name='openLive']) ~ * CallExpression[callee.name=${LOOKS_UP}]`,
      "This can refuse what was typed after the return gate has saved a reset. Look it up in openLive's `resolve`, which is asked before the gate (cli/open-live.ts).",
    ),
    "skip-says-why": never(
      "CallExpression[callee.callee.property.name=/^(skipIf|runIf)$/] > Literal.arguments:first-child:not([value=/\\[needs .+\\]/]), CallExpression[callee.callee.property.name=/^(skipIf|runIf)$/] > TemplateLiteral.arguments:first-child:not(:has(TemplateElement[value.raw=/\\[needs .+\\]/]))",
      "End the name with what it needs, `… [needs ffmpeg]`: the run's last line says what was not proved, and why (scripts/test-skipped.ts).",
    ),
    "typed-path": never(
      "CallExpression[callee.object.name='path'][callee.property.name='resolve'][arguments.length=1], CallExpression[callee.object.name='process'][callee.property.name='cwd'], MemberExpression[property.name='STUDIO_CWD'], Property[key.name='values'] Literal[value=/^(out|output|draft|report|transcript|score|kit|expect|map|video|sources|source-audio|mp3|mp3-out)$|-(file|dir|out|path)$/]",
      "A command runs in this package's folder, not where it was typed. Declare a file flag in `reads`, `writes` or `readLists` (cli/flags.ts), and pass a positional through inputPath or outputPath (cli/typed-path.ts).",
    ),
    "relint-all-rules": never("CallExpression[callee.name='runLintYielding'] > Identifier[name='allRules']", "The editor's live relint runs liveRules: some of the others roll the whole sequence up."),
  },
};
