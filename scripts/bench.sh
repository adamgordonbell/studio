#!/usr/bin/env bash
# Studio's performance benchmark: a fixed list of named cases on the public examples, each timed wall-clock with
# its STUDIO_TRACE stages, so machines can be compared (docs/performance-baselines.md).
#
#   just bench                     every case (about 20 min on an Intel i9 MacBook Pro)
#   just bench --quick             a few minutes: compile cold and warm, a deck capture, a --fast render, a splice
#   just bench --only a,b          the named cases (and the ones they need first)
#   just bench --list              the cases and what each measures
#   just bench --keep              leave the temporary project copies (printed at the end)
#   just bench --write             also fill this machine's column of docs/performance-baselines.md
#                                  (by CPU; elsewhere --write --column "render box")
#
# Each case runs on a copy of an example in a temporary folder outside the repo, with its own STUDIO_CACHE, so
# "cold" is cold for that case only and the real projects and ~/.studio-cache are never touched. A case whose
# footage or tool is missing is skipped with the reason. Results: out/bench/<stamp>-<host>.json, a markdown row per
# case and a machine line on stdout.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

QUICK=0 KEEP=0 ONLY="" LIST=0 WRITE=0 COLUMN=""
while [ $# -gt 0 ]; do
  case "$1" in
    --quick) QUICK=1 ;;
    --keep) KEEP=1 ;;
    --only) ONLY="$2"; shift ;;
    --only=*) ONLY="${1#--only=}" ;;
    --list) LIST=1 ;;
    --write) WRITE=1 ;;
    --column) COLUMN="$2"; shift ;;
    --column=*) COLUMN="${1#--column=}" ;;
    -h|--help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "bench: unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done

# name | needs (cases that must run first, in the same copy) | what it measures
CASES=(
  "compile-cold||kubecon-promo, empty cache: the 4K→1080p proxy, the pre-cut sound, the composition (faces from the sidecar)"
  "compile-warm|compile-cold|the same compile again: the fixed cost of every command"
  "face-detect||kubecon-promo with no faces sidecar: face detection over the cut (MediaPipe, the .venv)"
  "deck-capture||vertical/layouts, empty cache: Slidev build and Playwright capture of a 9:16 deck with <Behind>, <Over> and face boxes"
  "deck-capture-16x9||slides/slides, empty cache: a 16:9 deck as the whole frame, SceneCam focus moves"
  "deck-capture-morph||morph/showcase, empty cache: a 16:9 deck of moving holes over screen captures"
  "matte|compile-warm|motion analyse on kubecon-promo: the person matte of every kept range (Vision; on an Intel Mac the iGPU or CPU)"
  "matte-mouth||motion analyse on kubecon-promo as a camera with teeth, empty cache: mouth track + matte (one pass on Apple silicon)"
  "render-vertical|deck-capture|vertical/layouts, native render 720x1280: cut-outs, behind/over passes, captions, type"
  "render-4k|compile-warm|kubecon-promo/kubecon-type, native render at 3840x2160 with kinetic type"
  "render-fast|render-4k|the same, --fast (the 1080p proxy, half size)"
  "render-range|render-4k|--range 12-16 spliced into the 4K render"
  "render-changed|render-range|one type block's words edited, then --changed"
  "preview-play|render-4k|native preview window, 10 s of playback: frames shown, dropped, draw time (needs a GUI session)"
  "preview-screen|compile-warm|native preview window across kubecon-type's cut, read off the screen (scripts/glass): cadence, held, skipped and stale frames"
  "headroom||prep headroom on 3 s of the 4K take (--range 10-13): Vision matte, the cap drawn, HEVC encode"
  "grade||motion grade on the 4K take: measure white balance and levels (lightgrade, uv)"
  "lipsync||motion lipsync on the 4K take: picture against voice from the lips"
)
QUICK_CASES="compile-cold compile-warm deck-capture render-4k render-fast render-range"

if [ "$LIST" = 1 ]; then
  for c in "${CASES[@]}"; do IFS='|' read -r n _ what <<<"$c"; printf '%-18s %s\n' "$n" "$what"; done
  exit 0
fi

# ---- which cases run: the asked ones plus what they need ----
want=""
need_of() { for c in "${CASES[@]}"; do IFS='|' read -r n needs _ <<<"$c"; [ "$n" = "$1" ] && echo "$needs"; done; }
add() {
  local n=$1 d
  case " $want " in *" $n "*) return ;; esac
  d=$(need_of "$n"); [ -n "$d" ] && add "$d"
  want="$want $n"
}
if [ -n "$ONLY" ]; then
  for n in ${ONLY//,/ }; do
    [ -n "$(for c in "${CASES[@]}"; do IFS='|' read -r x _ <<<"$c"; [ "$x" = "$n" ] && echo y; done)" ] ||
      { echo "bench: no case $n (just bench --list)" >&2; exit 2; }
    add "$n"
  done
elif [ "$QUICK" = 1 ]; then
  for n in $QUICK_CASES; do add "$n"; done
else
  for c in "${CASES[@]}"; do IFS='|' read -r n _ <<<"$c"; add "$n"; done
fi
# run in the table's order
ordered=""
for c in "${CASES[@]}"; do IFS='|' read -r n _ <<<"$c"; case " $want " in *" $n "*) ordered="$ordered $n" ;; esac; done

# ---- the run's folders ----
STAMP=$(date +%Y%m%d-%H%M%S)
HOST=$(hostname -s 2>/dev/null || echo host)
OUT="$ROOT/out/bench"
RUN="$OUT/$STAMP-$HOST"
mkdir -p "$RUN"
TMP=$(mktemp -d "${TMPDIR:-/tmp}/studio-bench.XXXXXX")
RESULTS="$RUN/cases.jsonl"
: >"$RESULTS"
TSX="$ROOT/node_modules/.bin/tsx"
[ -x "$TSX" ] || { echo "bench: run just setup first (no node_modules)" >&2; exit 1; }

# no background worker; a choice of analysis helpers (STUDIO_ANALYSIS=separate|onepass, src/tools/onepass.ts) is kept
ANALYSIS="${STUDIO_ANALYSIS:+$STUDIO_ANALYSIS,}off"

now() { perl -MTime::HiRes=time -e 'printf "%.3f", time'; }
load() { sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}'; }

# record <case> <status> <seconds> <note> [extra json]
record() {
  local n=$1 st=$2 s=$3 note=$4 extra=${5:-"{}"}
  node -e '
    const [n, st, s, note, extra, load0, load1] = process.argv.slice(1);
    console.log(JSON.stringify({ case: n, status: st, seconds: s === "" ? null : Number(s), note,
      loadBefore: Number(load0) || null, loadAfter: Number(load1) || null, ...JSON.parse(extra) }));
  ' "$n" "$st" "$s" "$note" "$extra" "${LOAD0:-}" "$(load)" >>"$RESULTS"
  if [ "$st" = ok ]; then printf '  %-18s %8.1f s  %s\n' "$n" "$s" "$note"; else printf '  %-18s %8s    %s\n' "$n" "$st" "$note"; fi
}
skip() { record "$1" skipped "" "$2"; }

# timed <case> <timeout s> <cmd…>: runs it with its trace at $RUN/<case>.trace.json, log at $RUN/<case>.log.
# Sets T (seconds) and RC.
timed() {
  local n=$1 limit=$2
  shift 2
  if [ "$1" = motion ]; then # motion <copy dir> <script> <args…>, as a plain command perl can exec
    local dir=$2 script=$3
    shift 3
    set -- env STUDIO_CACHE="$dir/.cache" STUDIO_SCRIPT="$script" STUDIO_DESCRIPT_SYNC=0 STUDIO_ANALYSIS="$ANALYSIS" \
      "$TSX" src/cli.ts "$@"
  fi
  LOAD0=$(load)
  local t0 t1
  t0=$(now)
  STUDIO_TRACE="$RUN/$n.trace.json" perl -e 'alarm shift; exec @ARGV or die "exec: $!"' "$limit" "$@" >"$RUN/$n.log" 2>&1
  RC=$?
  t1=$(now)
  T=$(awk -v a="$t0" -v b="$t1" 'BEGIN { printf "%.2f", b - a }')
}

# finish <case> <note>: ok when RC is 0, else failed with the log's last line
finish() {
  local n=$1 note=$2 extra=${3:-"{}"}
  if [ "$RC" = 0 ]; then
    record "$n" ok "$T" "$note" "$extra"
  else
    record "$n" failed "$T" "exit $RC: $(grep -v '^\s*$' "$RUN/$n.log" | tail -1 | cut -c1-160)" "$extra"
  fi
}

# A copy of an example outside the repo: a project in no git repo writes its cache into <copy>/out, and with
# STUDIO_CACHE pointed into the copy the bundles and traces are its own too. The footage is hard-linked.
copy_example() { # copy_example <example> <dest>
  local src="$ROOT/examples/$1" dest=$2
  mkdir -p "$dest"
  rsync -a --exclude out --exclude .studio --exclude '*.parts' --exclude '*.mp4' "$src/" "$dest/"
  (cd "$src" && find . -name '*.parts' -prune -o -name '*.mp4' -type f -print) | while read -r f; do
    mkdir -p "$dest/$(dirname "$f")"
    ln "$src/$f" "$dest/$f" 2>/dev/null || cp "$src/$f" "$dest/$f"
  done
}
has_footage() { [ -f "$ROOT/examples/$1/media/host.mp4" ] || [ -f "$ROOT/examples/$1/media/host/head.mp4" ]; }
# why a case on <example> can't run: the example isn't in this checkout, or its footage isn't pulled
no_example() {
  if [ ! -d "$ROOT/examples/$1" ]; then echo "examples/$1 is not in this checkout"
  else echo "no footage: dvc pull -R examples/$1"; fi
}
motion() { # motion <copy dir> <script> <args…>: a Motion Script command on a copy, its cache in the copy
  local dir=$1 script=$2
  shift 2
  env STUDIO_CACHE="$dir/.cache" STUDIO_SCRIPT="$script" STUDIO_DESCRIPT_SYNC=0 STUDIO_ANALYSIS="$ANALYSIS" \
    "$TSX" src/cli.ts "$@"
}

KP="$TMP/kubecon-promo" VT="$TMP/vertical" SL="$TMP/slides" FD="$TMP/faces"
RENDER_BIN="$ROOT/renderer/target/release/studio-render"
PREVIEW_BIN="$ROOT/renderer/target/release/studio-preview"

# ---- machine ----
cpu=$(sysctl -n machdep.cpu.brand_string 2>/dev/null || uname -p)
pcores=$(sysctl -n hw.physicalcpu 2>/dev/null || echo "?")
lcores=$(sysctl -n hw.logicalcpu 2>/dev/null || echo "?")
ram=$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1073741824 ))
gpu=$(system_profiler SPDisplaysDataType 2>/dev/null | awk -F': ' '/Chipset Model/ {print $2}' | paste -sd '+' -)
macos="$(sw_vers -productVersion 2>/dev/null || uname -r)"
nodev=$(node -v)
# rustup's rustc honours renderer/rust-toolchain.toml (the one a render builds with); Homebrew's does not
rustv=$( (cd "$ROOT/renderer" && { [ -x "$HOME/.cargo/bin/rustc" ] && "$HOME/.cargo/bin/rustc" -V || rustc -V; } 2>/dev/null) | awk '{print $2}')
ffv=$(ffmpeg -version 2>/dev/null | awk 'NR==1 {print $3}')
power=$(pmset -g batt 2>/dev/null | awk -F"'" 'NR==1 {print $2}')
commit=$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null)
# the native render's encoder, as src/render/native.ts encoderFor picks it: $STUDIO_ENCODER (here or in the key
# file), else VideoToolbox on Apple silicon, x264 elsewhere. It moves the render cases by a third.
enc=${STUDIO_ENCODER:-$(grep -h '^STUDIO_ENCODER=' "${STUDIO_ENV_FILE:-$HOME/.config/studio/.env}" 2>/dev/null | tail -1 | cut -d= -f2)}
[ -n "$enc" ] || { [ "$(uname)-$(uname -m)" = Darwin-arm64 ] && enc=vt || enc=x264; }
MACHINE="$cpu, ${pcores}c/${lcores}t, ${ram} GB, GPU ${gpu:-?}, macOS $macos, Node $nodev, rustc ${rustv:-none}, ffmpeg ${ffv:-none}, encoder $enc"
echo "Studio bench $STAMP at $commit"
echo "machine: $MACHINE${power:+ ($power)}"
echo "cases:$ordered"
echo

# ---- the cases ----
for n in $ordered; do
  case $n in
    compile-cold)
      has_footage kubecon-promo || { skip $n "$(no_example kubecon-promo)"; continue; }
      copy_example kubecon-promo "$KP"
      timed $n 900 motion "$KP" kubecon-promo compile "$KP"
      finish $n "kubecon-promo, 33 s 4K take" ;;
    compile-warm)
      [ -d "$KP/out" ] || { skip $n "compile-cold did not run"; continue; }
      timed $n 300 motion "$KP" kubecon-promo compile "$KP"
      finish $n "nothing changed" ;;
    face-detect)
      has_footage kubecon-promo || { skip $n "no footage"; continue; }
      [ -x "$ROOT/.venv/bin/python" ] || [ -x "$(git -C "$ROOT" worktree list 2>/dev/null | awk 'NR==1 {print $1}')/.venv/bin/python" ] ||
        { skip $n "no Python venv: just setup-python"; continue; }
      copy_example kubecon-promo "$FD"
      rm -f "$FD/media/host.faces.json"
      timed $n 900 motion "$FD" kubecon-promo compile "$FD"
      finish $n "includes a proxy; see the face bounds stage" ;;
    deck-capture)
      has_footage vertical || { skip $n "$(no_example vertical)"; continue; }
      copy_example vertical "$VT"
      # the freeze card's plate asks Gemini for its fill: a network call (and a key) has no place in a benchmark
      sed -i.bak '/photo-card @freeze/d' "$VT/layouts.md"
      timed $n 1800 motion "$VT" layouts compile "$VT"
      finish $n "vertical/layouts: 6 slides, 3 passes (freeze card left out)" ;;
    deck-capture-16x9)
      has_footage slides || { skip $n "$(no_example slides)"; continue; }
      copy_example slides "$SL"
      timed $n 1800 motion "$SL" slides compile "$SL"
      finish $n "slides/slides: 6 slides with SceneCam" ;;
    deck-capture-morph)
      has_footage morph || { skip $n "$(no_example morph)"; continue; }
      copy_example morph "$TMP/morph"
      timed $n 1800 motion "$TMP/morph" showcase compile "$TMP/morph"
      finish $n "morph/showcase: 6 slides, held hole over capture swaps" ;;
    matte)
      [ -d "$KP/out" ] || { skip $n "compile-cold did not run"; continue; }
      command -v swift >/dev/null || { skip $n "no swift (Xcode command line tools): Vision runs through it"; continue; }
      timed $n 3600 motion "$KP" kubecon-masked analyse "$KP"
      dev=$(find "$KP/out" -name '*.json' -path '*analysis*' -exec grep -ho '"device": *"[^"]*"' {} + 2>/dev/null | sort -u | sed 's/.*: *"//; s/"//' | paste -sd, -)
      # The analysis JSON does not keep the device: read the log, where a fallback off the GPU is always announced
      if [ -z "$dev" ] && grep -q "Apple Vision" "$RUN/$n.log"; then
        if grep -q "gave noise, not a matte; made again on" "$RUN/$n.log"; then
          dev=$(grep -o "made again on [^ (]*\( CPU\)\{0,1\}" "$RUN/$n.log" | head -1 | sed 's/made again on //')
        else dev="the GPU"; fi
      fi
      finish $n "Vision on ${dev:-?}" "{\"device\": \"${dev:-}\"}" ;;
    matte-mouth)
      has_footage kubecon-promo || { skip $n "$(no_example kubecon-promo)"; continue; }
      command -v swift >/dev/null || { skip $n "no swift (Xcode command line tools): Vision runs through it"; continue; }
      copy_example kubecon-promo "$TMP/teeth"
      printf 'recordings:\n  host: camera\neffects:\n  host:\n    teeth: { strength: 0.6 }\n' >>"$TMP/teeth/studio.yaml"
      timed $n 3600 motion "$TMP/teeth" kubecon-promo analyse "$TMP/teeth"
      how="separate passes"
      grep -q "from one decode" "$RUN/$n.log" && how="one pass"
      finish $n "cold compile (proxy) + every kept range: $how" "{\"analysis\": \"$how\"}" ;;
    render-vertical)
      [ -d "$VT/out" ] || { skip $n "deck-capture did not run"; continue; }
      [ -x "$RENDER_BIN" ] || { skip $n "native renderer not built: cd renderer && cargo build --release"; continue; }
      # the matte first, untimed (the matte case times it): this case is the drawing
      motion "$VT" layouts analyse "$VT" >"$RUN/$n.analyse.log" 2>&1
      timed $n 3600 motion "$VT" layouts render "$VT"
      finish $n "720x1280, 33 s" ;;
    render-4k)
      [ -d "$KP/out" ] || { skip $n "compile-cold did not run"; continue; }
      [ -x "$RENDER_BIN" ] || { skip $n "native renderer not built: cd renderer && cargo build --release"; continue; }
      timed $n 3600 motion "$KP" kubecon-type render "$KP"
      finish $n "3840x2160, 33 s" ;;
    render-fast)
      [ -d "$KP/out" ] || { skip $n "compile-cold did not run"; continue; }
      timed $n 1800 motion "$KP" kubecon-type render "$KP" --fast
      finish $n "1920x1080 from the proxy" ;;
    render-range)
      ls "$KP"/out/*.mp4 >/dev/null 2>&1 || { skip $n "render-4k did not run"; continue; }
      timed $n 1800 motion "$KP" kubecon-type render "$KP" --range 12-16
      finish $n "4 s, widened to keyframes, spliced" ;;
    render-changed)
      ls "$KP"/out/*.mp4 >/dev/null 2>&1 || { skip $n "render-4k did not run"; continue; }
      sed -i.bak 's#RUNS ON / KUBERNETES#RUNS ON / CLUSTERS#' "$KP/kubecon-type.md"
      timed $n 1800 motion "$KP" kubecon-type render "$KP" --changed
      finish $n "one type block's words" ;;
    preview-play)
      [ -x "$PREVIEW_BIN" ] || { skip $n "native preview not built"; continue; }
      [ -d "$KP/out" ] || { skip $n "compile-cold did not run"; continue; }
      [ "$(uname)" = Darwin ] || { skip $n "macOS only"; continue; }
      stats="$RUN/$n.stats.json"
      # silent: --volume 0 is a gain in the audio callback, so the audio clock (and the timing measured) is unchanged;
      # --cache off: the live drawing is what is measured, whatever the render cache holds
      wrap="$TMP/preview-wrap.sh"
      printf '#!/bin/sh\nexec "%s" "$@" --no-focus --volume 0 --cache off --script "wait-shown; wait 1500; play; wait 10000; stats %s; quit"\n' \
        "$PREVIEW_BIN" "$stats" >"$wrap"
      chmod +x "$wrap"
      STUDIO_PREVIEW_BIN="$wrap" timed $n 180 motion "$KP" kubecon-type preview "$KP" --engine=native
      if [ -f "$stats" ]; then
        extra=$(node -e '
          const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf-8"));
          const p = s.play ?? {};
          console.log(JSON.stringify({ preview: { fps: p.fps, presented: p.presented, dropped: p.dropped, stale: p.stale,
            drawP50: p.drawMs?.p50, drawP95: p.drawMs?.p95, startupMs: s.startupMs } }));' "$stats")
        note=$(node -e 'const p = JSON.parse(process.argv[1]).preview;
          console.log(`${p.fps} fps shown, ${p.dropped} dropped, draw p50 ${p.drawP50} ms p95 ${p.drawP95} ms`)' "$extra")
        RC=0 finish $n "$note" "$extra"
      else
        skip $n "no stats from the window (needs a logged-in GUI session): see $RUN/$n.log"
      fi ;;
    preview-screen)
      [ -x "$PREVIEW_BIN" ] || { skip $n "native preview not built"; continue; }
      [ -d "$KP/out" ] || { skip $n "compile-cold did not run"; continue; }
      [ "$(uname)" = Darwin ] || { skip $n "macOS only"; continue; }
      [ -d "$HOME/Applications/Glass.app" ] || { skip $n "no Glass.app: scripts/glass/build.sh, then allow it Screen Recording"; continue; }
      # 24 s to the end (32.5 s), across the cut at 30.2 s: the window stamps each frame's number (--stamp), Glass
      # records what the window server shows, and the same frames drawn one by one (--dump-frames, a quarter size)
      # say which neighbours differ, so an old picture shown as a new frame is caught (it froze ~23 frames a cut)
      stats="$RUN/$n.stats.json" tsv="$RUN/$n.glass.tsv" ref="$TMP/screen-ref"
      wrap="$TMP/screen-wrap.sh"
      cat >"$wrap" <<WRAP
#!/bin/sh
"$PREVIEW_BIN" "\$@" --no-focus --on-top --stamp --volume 0 --cache off --title studio-bench-screen \\
  --script "seek 720; wait-shown; wait 2000; play; wait 9500; stats $stats; quit" &
pid=\$!
"$ROOT/scripts/glass/glass" studio-bench-screen 15 "$tsv" >"$RUN/$n.glass.log" 2>&1
wait \$pid
"$PREVIEW_BIN" "\$@" --scale 0.25 --dump-frames "\$(seq -s, 715 1000)" --png-dir "$ref" >"$RUN/$n.ref.log" 2>&1
WRAP
      chmod +x "$wrap"
      STUDIO_PREVIEW_BIN="$wrap" timed $n 300 motion "$KP" kubecon-type preview "$KP" --engine=native
      if [ -f "$stats" ] && [ -s "$tsv" ]; then
        fps=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf-8")).fps)' "$stats")
        node "$ROOT/scripts/glass/report.mjs" "$tsv" --fps "$fps" --ref "$ref" --stats "$stats" --json "$RUN/$n.screen.json" >"$RUN/$n.screen.txt"
        extra=$(node -e '
          const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf-8"));
          const { cadence, uneven, held, longestMs, skipped, stale, unlike, frames } = s;
          // the exact cadence: refreshes between frames from presentedTime (the capture times jitter)
          const presented = JSON.parse(require("fs").readFileSync(process.argv[2], "utf-8")).screen?.cadence;
          console.log(JSON.stringify({ screen: { frames, cadence, presented, uneven, held, longestMs, skipped, stale, unlike } }));' "$RUN/$n.screen.json" "$stats")
        note=$(cat "$RUN/$n.screen.txt")
        # what fails it: an old picture shown as a new frame (or one like neither), or the picture stopping (a frame
        # held twice its time)
        bad=$(node -e 'const s = JSON.parse(process.argv[1]).screen; console.log(s.frames < 100 || s.stale > 0 || s.unlike > 0 || s.held > 0 ? 1 : 0)' "$extra")
        if [ "$bad" = 1 ]; then echo "$note" >>"$RUN/$n.log"; RC=1; else RC=0; fi
        finish $n "$note" "$extra"
      else
        skip $n "no recording (Glass needs Screen Recording; the window a GUI session): see $RUN/$n.log, $RUN/$n.glass.log"
      fi ;;
    headroom)
      has_footage kubecon-promo || { skip $n "no footage"; continue; }
      command -v swift >/dev/null || { skip $n "no swift: the matte runs through Vision"; continue; }
      mkdir -p "$TMP/headroom"
      timed $n 1800 "$ROOT/prep/prep-cli.sh" headroom "$ROOT/examples/kubecon-promo/media/host.mp4" \
        "$TMP/headroom/host-hr.mp4" --range 10-13
      finish $n "90 frames at 4K" ;;
    grade)
      has_footage kubecon-promo || { skip $n "no footage"; continue; }
      command -v uv >/dev/null || { skip $n "no uv: src/tools/helpers/lightgrade is a uv script"; continue; }
      cp "$ROOT/examples/kubecon-promo/media/host.mp4" "$TMP/grade.mp4" 2>/dev/null
      timed $n 600 env STUDIO_CACHE="$TMP/.cache" "$TSX" src/cli.ts grade "$TMP/grade.mp4"
      finish $n "measure only, no --write" ;;
    lipsync)
      has_footage kubecon-promo || { skip $n "no footage"; continue; }
      mkdir -p "$TMP/lipsync"
      ln "$ROOT/examples/kubecon-promo/media/host.mp4" "$TMP/lipsync/host.mp4" 2>/dev/null ||
        cp "$ROOT/examples/kubecon-promo/media/host.mp4" "$TMP/lipsync/host.mp4"
      timed $n 1200 env STUDIO_CACHE="$TMP/.cache" "$TSX" src/cli.ts lipsync "$TMP/lipsync/host.mp4"
      finish $n "33 s, measure only" ;;
  esac
done

# ---- the report ----
if [ "$WRITE" = 1 ] && [ -z "$COLUMN" ]; then
  case "$cpu" in
    *"Apple M5"*) COLUMN="Apple M5" ;;
    *i9-9880H*) COLUMN="Intel MacBook Pro" ;;
    *) echo "bench: --write doesn't know this machine's column; give --column \"<header>\"" >&2 ;;
  esac
fi
[ "$WRITE" = 1 ] && [ -n "$COLUMN" ] && export BENCH_COLUMN="$COLUMN"
node "$ROOT/scripts/bench-report.mjs" "$RUN" "$MACHINE" "$commit" "$STAMP" "$OUT/$STAMP-$HOST.json"

if [ "$KEEP" = 1 ]; then echo "copies kept: $TMP"; else rm -rf "$TMP"; fi
