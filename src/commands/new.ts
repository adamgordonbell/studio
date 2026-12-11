// `studio new <name>`: an empty project in the layout of docs/architecture.md § Video project structure.
//
//   <name>/
//     studio.yaml      name, brand, `studio: latest` (it runs with the Studio checked out here until
//                      `studio upgrade` pins it)
//     <name>.md        the first script: a VIDEO line for the recording studio pull will bring, and comments
//                      saying what comes next
//     media/  notes/
//     .gitignore       Studio's links, renders, and every recording under media/ (large files are DVC's: the
//                      pointer is tracked, the bytes are not)
//     README.md
//
// It refuses a folder that already has anything in it.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_BRAND, scaffoldDeckTheme } from "../theme-dirs";

const GITIGNORE = `# Studio project (docs/architecture.md § Video project structure). Scripts, deck, notes and small media JSON are in git; recordings
# are DVC's (\`dvc add\` leaves a .dvc pointer beside each, which is tracked); renders are rebuilt.

# Studio's links (the cache, the brand's public files, the background loops)
.studio
/brand
/shared

# out/: <script>.mp4 is the latest render; a kept version goes to DVC, so its pointer is tracked
/out/*
!/out/*.dvc

# recordings and sound: never in git, whether or not DVC has them yet
/media/**/*.mp4
/media/**/*.mov
/media/**/*.m4a
/media/**/*.wav
`;

/** A project's options: a deck as the frame (`--deck`), and the frame's shape (`--frame 9:16`). */
export interface NewOptions {
  deck?: boolean;
  portrait?: boolean;
}

const script = (name: string, o: NewOptions = {}): string =>
  // a script has to open with a VIDEO line: this one names where studio pull will put the recording
  `VIDEO head ${name}/head
${o.deck ? `VIDEO deck deck/${name}.md\n` : ""}${o.portrait ? "FRAME 9:16\n" : ""}${o.deck ? "\n> active deck pip=head pos=region:host\n" : ""}
// ${name}: nothing recorded yet.
//
// 1. Record in Descript and cut there.
// 2. studio pull ${name} <descript project url or id> "<composition>" "<camera track>"
//    downloads the recording to media/${name}/head.mp4, writes the cut and Descript's word timings beside it,
//    points the VIDEO line at it, and puts the cut's words below, a sentence a line.
// 3. studio audio ${name}     enhance the sound (Auphonic) and put it into the recording
// 4. studio status            what each take has had done to it
// 5. studio render ${name}
//
// The words spoken go below (studio pull writes them), then cues (docs/msm-spec.md in Studio).
`;

/**
 * A deck that is the whole frame (docs/building-a-video.md): one slide, the camera filling it. Studio links its
 * Slidev runtime, the add-on and the theme (fonts included) into the folder at the first compile, so the deck needs
 * no package.json of its own. canvasWidth sets the type's scale: 552 on 9:16 gives the same canvas height (981) as
 * 980 on 16:9, so slide sizes carry over between the two.
 */
const deck = (name: string, brand: string, portrait: boolean): string =>
  `---
theme: ${scaffoldDeckTheme(brand)}
addons:
  - studio
title: ${name}
colorSchema: dark
aspectRatio: ${portrait ? "9/16" : "16/9"}
canvasWidth: ${portrait ? 552 : 980}
transition: fade
holeMorph: 0.6
name: full
---

<!-- One slide per camera layout: the camera plays in the host hole wherever a slide puts it; a slide's other
     <Hole id="…"> or <Region id="…"> take shots (pos=region:<id>) or the captions (caption-style pos=region:<id>). -->

<Hole id="host" style="position: absolute; inset: 0" />
`;

const readme = (name: string): string =>
  `# ${name}

A Studio project (\`docs/architecture.md\` in the Studio repo, Video project structure). Run \`studio\` from anywhere in here.

- \`${name}.md\`: the script. Every top-level \`.md\` but this one is a video.
- \`media/<script>/\`: that script's recording, its Descript cut (\`*.edits.msm\`) and \`project.yaml\` (the Descript
  link, and the \`take:\` record of what was done to the recording).
- \`out/\`: renders.

\`studio status\` says where each take stands.
`;

/** Scaffold `dir` (its last part is the project's name). Returns the files written, relative to it. */
export function scaffold(dir: string, brand = DEFAULT_BRAND, opts: NewOptions = {}): string[] {
  const name = path.basename(dir);
  if (!/^[\w][\w.-]*$/.test(name)) throw new Error(`"${name}" is not a project name (letters, digits, - _ .)`);
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} exists and is not empty`);
  const files: Record<string, string> = {
    "studio.yaml": `# Studio project (docs/architecture.md § Video project structure)\nname: ${name}\nbrand: ${brand}\nstudio: latest\n`,
    [`${name}.md`]: script(name, opts),
    ...(opts.deck ? { [`deck/${name}.md`]: deck(name, brand, !!opts.portrait) } : {}),
    ".gitignore": GITIGNORE,
    "README.md": readme(name),
  };
  for (const sub of ["media", "notes", ...(opts.deck ? ["deck"] : [])])
    mkdirSync(path.join(dir, sub), { recursive: true });
  for (const [f, body] of Object.entries(files)) writeFileSync(path.join(dir, f), body);
  return Object.keys(files);
}

export function cmdNew(dir: string, args: string[]): void {
  const i = args.indexOf("--brand");
  try {
    const f = args.indexOf("--frame");
    const frame = f >= 0 ? args[f + 1] : undefined;
    if (frame !== undefined && frame !== "9:16" && frame !== "16:9")
      throw new Error(`--frame takes 9:16 or 16:9, got "${frame ?? ""}"`);
    const files = scaffold(path.resolve(dir), i >= 0 ? args[i + 1] : undefined, {
      deck: args.includes("--deck"),
      portrait: frame === "9:16",
    });
    console.log(`→ ${path.resolve(dir)}: ${files.join(", ")}, media/, notes/`);
    console.log(
      `  next: cd ${path.basename(dir)} && studio pull ${path.basename(dir)} <descript project> "<composition>" "<track>"`,
    );
    console.log(
      `  the Descript project is its URL (web.descript.com/…) or the id in it; the composition and track are the names Descript shows`,
    );
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    process.exit(1);
  }
}
