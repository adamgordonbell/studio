/**
 * clock-audit.ts — the clock checks the type system cannot make (docs/coordinate-system.md).
 *
 * The clock types stop a time being ASSIGNED or PASSED on the wrong clock. They do not stop
 * two clocks being compared or subtracted (`trackTime - seqTime` is just number arithmetic),
 * and an `as*` marker is a claim nobody checks. This reads the program's types and fails on:
 *
 *   MIX      an arithmetic or comparison whose two sides are on different clocks
 *   REBRAND  a marker applied to a value already typed on ANOTHER clock (asSeq(trackTime)) —
 *            either the value's type is wrong or the marker is
 *   NOOP     a marker applied to a value already on that clock (a claim that adds nothing)
 *
 *   UNIT     seconds of a recording (`RecDur`, or a difference of two times on a recording's clock)
 *            added to, taken from or compared with seconds as played (`PlayDur`, `CompT`)
 *
 * and reports, without failing: NARROW (a clip-clock time declared to be one of its two
 * clocks — legitimate, should sit behind a check of which) and BARE (a plain number given a
 * clock: the boundaries where a clock is first stated).
 *
 *   npm run check:clocks            # fails on MIX / REBRAND / NOOP / UNIT
 *   npm run check:clocks -- --all   # also lists NARROW and BARE
 *
 * Tests are not scanned (fixtures re-brand on purpose).
 */
import ts from "typescript";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT } from "./exit.js";
const BR: Record<string, string[]> = { TrackT: ["track"], SeqT: ["seq"], CompT: ["comp"], RefT: ["seq", "track"] };
const MARK: Record<string, string[]> = { asTrack: ["track"], asSeq: ["seq"], asComp: ["comp"], asRef: ["seq", "track"] };
const found: string[] = [];
function run(cfg: string) {
  const c = ts.readConfigFile(cfg, ts.sys.readFile);
  const p = ts.parseJsonConfigFileContent(c.config, ts.sys, path.dirname(cfg));
  const prog = ts.createProgram(p.fileNames, p.options);
  const ck = prog.getTypeChecker();
  const brands = (t: ts.Type): Set<string> => {
    const out = new Set<string>();
    const visit = (x: ts.Type) => {
      if (x.isUnion()) return x.types.forEach(visit);
      const s = ck.typeToString(x);
      for (const [k, v] of Object.entries(BR)) if (s === k) v.forEach((b) => out.add(b));
      const prop = x.getProperty?.("__clock") ?? x.getProperties?.().find((q) => /clock/i.test(q.name));
      if (prop && out.size === 0) {
        const pt = ck.typeToString(ck.getTypeOfSymbol(prop));
        out.add(pt.replace(/"/g, ""));
      }
    };
    visit(t);
    return out;
  };
  const parts = (t: ts.Type): ts.Type[] => (t.isUnion() ? t.types.flatMap(parts) : [t]);
  /** The unit a time on this clock moves by. Sequence time has none: a track plays on it, and a
   *  composition's clip cites it. */
  const clockUnit = (e: ts.Expression): string | undefined => {
    const b = brands(ck.getTypeAtLocation(e));
    return b.has("comp") ? "played" : b.has("track") ? "recorded" : undefined;
  };
  /** Whose seconds a length counts: its type's, or its two ends' or its two parts'. */
  const unitOf = (e: ts.Expression): string | undefined => {
    if (ts.isParenthesizedExpression(e)) return unitOf(e.expression);
    if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.MinusToken || e.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
      const ends = clockUnit(e.left);
      if (e.operatorToken.kind === ts.SyntaxKind.MinusToken && ends && ends === clockUnit(e.right)) return ends;
      const a = unitOf(e.left);
      return a === unitOf(e.right) ? a : undefined;
    }
    for (const x of parts(ck.getTypeAtLocation(e))) {
      const unit = x.getProperties().find((q) => /unitBrand/.test(q.name));
      if (unit) return /played|recorded/.exec(ck.typeToString(ck.getTypeOfSymbol(unit)))?.[0];
    }
  };
  const OPS = new Set([ts.SyntaxKind.MinusToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.PlusToken, ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken]);
  for (const sf of prog.getSourceFiles()) {
    if (sf.isDeclarationFile || sf.fileName.includes("node_modules") || /(^|\/)test\//.test(sf.fileName)) continue;
    const rel = path.relative(fileURLToPath(new URL("..", import.meta.url)), sf.fileName);
    const at = (n: ts.Node) => `${rel}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
    const list = (s: Iterable<string>) => `[${[...s].join(",")}]`;
    const walk = (n: ts.Node) => {
      if (ts.isBinaryExpression(n) && OPS.has(n.operatorToken.kind)) {
        const a = brands(ck.getTypeAtLocation(n.left)), b = brands(ck.getTypeAtLocation(n.right));
        if (a.size && b.size && ![...a].some((x) => b.has(x))) found.push(`MIX\t${at(n)}\t${list(a)} ${n.operatorToken.getText()} ${list(b)}\t${n.getText().slice(0, 110).replace(/\s+/g, " ")}`);
        const u = unitOf(n.left) ?? clockUnit(n.left), v = unitOf(n.right) ?? clockUnit(n.right);
        if (u && v && u !== v) found.push(`UNIT\t${at(n)}\t${u} ${n.operatorToken.getText()} ${v}\t${n.getText().slice(0, 110).replace(/\s+/g, " ")}`);
      }
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && MARK[n.expression.text] && n.arguments.length === 1) {
        const want = MARK[n.expression.text];
        const have = brands(ck.getTypeAtLocation(n.arguments[0]));
        if (have.size === 0) found.push(`BARE\t${at(n)}\t${n.expression.text}`);
        else if (![...have].some((x) => want.includes(x))) found.push(`REBRAND\t${at(n)}\t${list(have)} -> ${n.expression.text}\t${n.getText().slice(0, 110).replace(/\s+/g, " ")}`);
        else if ([...have].every((x) => want.includes(x)) && have.size <= want.length && [...want].every((x) => have.has(x))) found.push(`NOOP\t${at(n)}\t${n.getText().slice(0, 90).replace(/\s+/g, " ")}`);
        else found.push(`NARROW\t${at(n)}\t${list(have)} -> ${n.expression.text}\t${n.getText().slice(0, 110).replace(/\s+/g, " ")}`);
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
}
for (const cfg of ["tsconfig.json", "client/tsconfig.check.json"]) run(cfg);
const lines = [...new Set(found)].sort();
const bad = lines.filter((l) => /^(MIX|REBRAND|NOOP|UNIT)\t/.test(l));
const all = process.argv.includes("--all");
for (const l of all ? lines : bad) console.log(l);
const n = (k: string) => lines.filter((l) => l.startsWith(k + "\t")).length;
console.log(`clock-audit: ${n("MIX")} mixed, ${n("REBRAND")} re-branded, ${n("NOOP")} no-op, ${n("UNIT")} mixed units · ${n("NARROW")} narrowed, ${n("BARE")} boundary markers`);
if (bad.length > 0) process.exit(EXIT.refused);
