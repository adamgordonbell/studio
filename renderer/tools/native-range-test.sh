#!/usr/bin/env bash
# native-range-test: `motion render --range` and `--changed` with --engine=native, end to end on a real project.
#
#   renderer/tools/native-range-test.sh <project> --edit '<sed expression>' [--range s-e] [--full] [--mixed]
#                                [--work <dir>] [--keep]
#
#   <project>   a project folder to copy (new layout: <script>.md, studio.yaml, media/). It is only read: the test
#               works in a copy (--work, default a fresh temp folder), with the big media files linked.
#   --edit      a sed expression that changes part of the script, so that part of the video changes and its length
#               does not: e.g. 's/zoom=1.15 origin/zoom=1.25 origin/'
#   --range     the slice for the --range render (default 5-8)
#   --full      render at full quality. The default is --fast (half size, from proxies): the same splice code on a
#               quarter of the pixels, which is what a 4K project needs to be a test and not an afternoon
#   --mixed     also the two engines on one output (two Remotion renders: slower): a Remotion full render, then
#               --changed --engine=native, which has to render in full (M); then --range --engine=remotion into
#               that, which has to come out whole from one encode (X)
#   --keep      keep the work folder (it is kept anyway when a check fails)
#   --reuse     measure the renders a kept --work folder already holds, rendering nothing (while changing the checks)
#
#   HEAVY=<command>   put in front of every render (a job limiter on a shared machine)
#
# What it renders, all with the native engine:
#   A  the project in full                       C  the edited project in full, fresh (the reference)
#   B  the edit, then --changed, spliced into A  D  --range of a slice, spliced into B
# and what it checks of B and D:
#   - the stream: the same video parameters as A (ffprobe, extradata included), the same audio format and about
#     the same audio bitrate, every frame present once at 1/30 s, sound and picture starting at 0 and equally long
#   - outside the re-rendered parts (which each render's log names) the frames are the previous output's, bit for
#     bit: the video was copied
#   - against C, frame by frame: SSIM over the re-rendered part, and around each join the frame matches the same
#     frame of C better than the one before or after it (nothing duplicated, dropped or shifted)
#   - the sound against C's: correlation over the whole, and across each join with no lag
# Needs ffmpeg, ffprobe and node; the native renderer built (renderer/README.md).

set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

SRC="" EDIT="" RANGE="5-8" FAST="--fast" MIXED="" WORK="" KEEP="" REUSE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --edit) EDIT="$2"; shift 2 ;;
    --range) RANGE="$2"; shift 2 ;;
    --work) WORK="$2"; shift 2 ;;
    --full) FAST=""; shift ;;
    --mixed) MIXED=1; shift ;;
    --keep) KEEP=1; shift ;;
    --reuse) REUSE=1; shift ;;
    -h | --help) sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) SRC="$1"; shift ;;
  esac
done
[ -n "$SRC" ] && [ -n "$EDIT" ] || { sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
SRC="$(cd "$SRC" && pwd -P)"
for tool in ffmpeg ffprobe node; do
  command -v "$tool" >/dev/null || { echo "native-range-test: skipped, $tool is not installed"; exit 0; }
done
BIN="${STUDIO_RENDER_BIN:-$ROOT/renderer/target/release/studio-render}"
[ -x "$BIN" ] || { echo "native-range-test: skipped, the native renderer is not built ($BIN)"; exit 0; }

# SSIM a re-rendered frame must reach against the fresh render's (two encodes of one picture), and the sound's
# correlation with the fresh render's (two AAC encodes of one mix)
MIN_SSIM="${MIN_SSIM:-0.98}"
MIN_AUDIO="${MIN_AUDIO:-0.995}"
SHIFT="${SHIFT:-0.003}"
MIN_MIXED="${MIN_MIXED:-0.97}"
FPS=30

# ---------------------------------------------------------------------------------------------------------------
# the copy
# ---------------------------------------------------------------------------------------------------------------
[ -n "$WORK" ] || WORK="$(mktemp -d "${TMPDIR:-/tmp}/native-range-test.XXXXXX")"
mkdir -p "$WORK"
WORK="$(cd "$WORK" && pwd -P)"
case "$WORK/" in "$SRC"/*) echo "✗ --work is inside the project: the test never writes there" >&2; exit 2 ;; esac
P="$WORK/project"   # the copy
R="$WORK/renders"   # A.mp4, B.mp4 … and what was measured of them
if [ -n "$REUSE" ]; then
  [ -s "$R/C.mp4" ] || { echo "✗ --reuse: no renders in $R" >&2; exit 2; }
  rm -f "$R"/*.ssim "$R"/*.join*
else
  rm -rf "$P" "$R"
  mkdir -p "$P" "$R"
fi

# everything small is copied, anything over 1 MB (the recordings) is linked; caches and renders stay behind
setup() {
  (cd "$SRC" && find . \( -name .studio -o -name out -o -name .git -o -name node_modules \) -prune -o -type f -print) |
    while IFS= read -r f; do
      mkdir -p "$P/$(dirname "$f")"
      if [ "$(wc -c <"$SRC/$f")" -gt 1048576 ]; then ln -s "$SRC/$f" "$P/$f"; else cp "$SRC/$f" "$P/$f"; fi
    done
}
[ -n "$REUSE" ] || setup
SCRIPT="$(cd "$P" && ls *.md | grep -v '^README.md$' | head -1)"
[ -n "$SCRIPT" ] || { echo "✗ no script (<name>.md) in $SRC" >&2; exit 2; }
[ -n "$REUSE" ] || cp "$P/$SCRIPT" "$R/script.orig"
sed "$EDIT" "$R/script.orig" >"$R/script.edited"
cmp -s "$R/script.orig" "$R/script.edited" && { echo "✗ --edit '$EDIT' changes nothing in $SCRIPT" >&2; exit 2; }

FAILS=0
ok() { echo "  ✓ $*"; }
bad() { echo "  ✗ $*"; FAILS=$((FAILS + 1)); }
# check <what> <command…>: the command's success is the check
check() { local what="$1"; shift; if "$@"; then ok "$what"; else bad "$what"; fi; }

N=0
# motion <args…>: a Studio command on the copy, its output in renders/<n>-<verb>.log (shown if it fails)
motion() {
  N=$((N + 1))
  LOG="$R/$N-$1.log"
  echo "→ motion $* " | sed "s|$P|<copy>|"
  # shellcheck disable=SC2086
  if ! (cd "$ROOT" && ${HEAVY:-} node_modules/.bin/tsx src/cli.ts "$@" >"$LOG" 2>&1); then
    tr '\r' '\n' <"$LOG" | tail -30
    echo "✗ motion $* failed ($LOG)"
    exit 1
  fi
}
OUT=""
# keep <name>: the output as renders/<name>.mp4 (a clone where the filesystem has them), with its record
keep() {
  [ -n "$OUT" ] || OUT="$(find "$P" -name "output${FAST:+-fast}.mp4" -not -path '*/node_modules/*' | head -1)"
  cp -c "$OUT" "$R/$1.mp4" 2>/dev/null || cp "$OUT" "$R/$1.mp4"
  cp "${OUT%.mp4}.built.json" "$R/$1.built.json" 2>/dev/null || true
  cp "$LOG" "$R/$1.log"
}

# ---------------------------------------------------------------------------------------------------------------
# measuring
# ---------------------------------------------------------------------------------------------------------------
probe() { ffprobe -v error "$@"; }
# what has to match for two videos' packets to sit in one stream (src/render/splice.ts, streamParams), and the colour
vparams() {
  probe -select_streams v -show_entries \
    stream=codec_name,profile,level,width,height,pix_fmt,color_range,color_space,time_base,r_frame_rate,extradata_hash \
    -show_data_hash sha256 -of compact=p=0 "$1"
}
aparams() { probe -select_streams a -show_entries stream=codec_name,profile,sample_rate,channels,time_base -of compact=p=0 "$1"; }
field() { probe -select_streams "$2" -show_entries "stream=$3" -of csv=p=0 "$1" | head -1 | tr -d ,; }
frames() { probe -select_streams v -count_packets -show_entries stream=nb_read_packets -of csv=p=0 "$1" | tr -d ,; }
# every frame once, 1/FPS apart, from 0
cadence() {
  probe -select_streams v -show_entries packet=pts_time -of csv=p=0 "$1" | tr -d , | sort -n |
    awk -v n="$2" -v fps=$FPS '{ d = $1 - (NR - 1) / fps; if (d > 0.004 || d < -0.004) off++ } END { exit !(NR == n && off == 0) }'
}
md5s() { [ -s "$R/$1.md5" ] || ffmpeg -v error -i "$R/$1.mp4" -map 0:v -f framemd5 - | grep -v '^#' | awk -F, '{ print $NF }' >"$R/$1.md5"; }
# parts <x>: the frame windows x's render re-rendered, "first after" a line, from what it printed
# ("→ Re-rendering 5–8s (…)", and "widened to the old output's keyframes: 0–8.333s (…)" when it widened them)
parts() {
  { grep "widened to the old output's keyframes" "$R/$1.log" || grep "Re-rendering" "$R/$1.log"; } | tail -1 |
    sed 's/.*: //; s/.*Re-rendering //; s/ (.*//' | tr ',' '\n' |
    awk -v fps=$FPS '{ gsub(/[ s]/, ""); split($0, t, "–"); printf "%d %d\n", t[1] * fps + 0.5, t[2] * fps + 0.5 }'
}
# ssim <x> <y> <out> [select expression for x] [the same for y]: per-frame SSIM (All) of x against y, one a line
ssim() {
  local sx="${4:-1}" sy="${5:-${4:-1}}"
  ffmpeg -v error -i "$R/$1.mp4" -i "$R/$2.mp4" -lavfi \
    "[0:v]select='$sx',setpts=N/TB[x];[1:v]select='$sy',setpts=N/TB[y];[x][y]ssim=stats_file=$3.raw" -f null - 2>&1
  sed -n 's/.* All:\([0-9.]*\).*/\1/p' "$3.raw" >"$3"
  rm -f "$3.raw"
}
pcm() { [ -s "$R/$1.f32" ] || ffmpeg -v error -i "$R/$1.mp4" -map 0:a -ac 1 -ar 48000 -f f32le "$R/$1.f32"; }
# audio <x> <y> <join frames…>: correlation of x's sound with y's over the whole, and across each join (the
# second either side of it, and the best lag within ±20 ms). Prints lines; fails under MIN_AUDIO or with a lag.
audio() {
  local x="$1" y="$2"; shift 2
  pcm "$x"; pcm "$y"
  node - "$R/$x.f32" "$R/$y.f32" "$MIN_AUDIO" "$FPS" "$@" <<'JS'
const fs = require("fs");
const [fx, fy, min, fps, ...joins] = process.argv.slice(2);
const read = (f) => { const b = fs.readFileSync(f); return new Float32Array(b.buffer, b.byteOffset, b.length >> 2); };
const x = read(fx), y = read(fy);
// correlation of x[a..b) with y shifted by lag
const corr = (a, b, lag = 0) => {
  let xy = 0, xx = 0, yy = 0;
  for (let i = Math.max(a, 0, -lag); i < Math.min(b, x.length, y.length - lag); i++) {
    xy += x[i] * y[i + lag]; xx += x[i] * x[i]; yy += y[i + lag] * y[i + lag];
  }
  return xx && yy ? xy / Math.sqrt(xx * yy) : 1; // silence against silence
};
let fail = Math.abs(x.length - y.length) > 1024;
const whole = corr(0, Math.min(x.length, y.length));
console.log(`    sound: ${x.length} samples against ${y.length}, correlation ${whole.toFixed(5)}`);
if (whole < +min) fail = true;
for (const j of joins) {
  const at = Math.round((+j / +fps) * 48000), a = at - 48000, b = at + 48000;
  let best = 0, bestC = -2;
  for (let lag = -960; lag <= 960; lag++) { const c = corr(a, b, lag); if (c > bestC) { bestC = c; best = lag; } }
  // right at the join: 50 ms either side, where a gap or a repeat of a few ms would show
  const tight = corr(at - 2400, at + 2400);
  console.log(`    sound across frame ${j}: correlation ${corr(a, b).toFixed(5)} (±1 s), ${tight.toFixed(5)} (±50 ms), best lag ${best} samples`);
  if (corr(a, b) < +min || tight < +min - 0.01 || best !== 0) fail = true;
}
process.exit(fail ? 1 : 0);
JS
}

# compare <spliced> <previous> <fresh>: every check of one spliced output
compare() {
  local x="$1" prev="$2" fresh="$3" total a b
  echo "$x (spliced into $prev), against $fresh (rendered fresh)"
  total="$(frames "$R/$fresh.mp4")"

  check "video stream parameters are $prev's" [ "$(vparams "$R/$x.mp4")" = "$(vparams "$R/$prev.mp4")" ]
  check "audio format is $prev's ($(aparams "$R/$x.mp4"))" [ "$(aparams "$R/$x.mp4")" = "$(aparams "$R/$prev.mp4")" ]
  local bx bf
  bx="$(field "$R/$x.mp4" a bit_rate)"; bf="$(field "$R/$fresh.mp4" a bit_rate)"
  check "audio bitrate $((bx / 1000))k is within 15% of a full render's $((bf / 1000))k" \
    [ $((bx * 100)) -ge $((bf * 85)) -a $((bx * 100)) -le $((bf * 115)) ]
  check "$total frames, each once, 1/$FPS s apart" cadence "$R/$x.mp4" "$total"
  check "picture and sound start at 0 ($(field "$R/$x.mp4" v start_time), $(field "$R/$x.mp4" a start_time))" \
    [ "$(field "$R/$x.mp4" v start_time)$(field "$R/$x.mp4" a start_time)" = "0.0000000.000000" ]
  check "picture and sound are as long as $fresh's ($(field "$R/$x.mp4" v duration) s, $(field "$R/$x.mp4" a duration) s)" \
    [ "$(field "$R/$x.mp4" v duration) $(field "$R/$x.mp4" a duration)" = "$(field "$R/$fresh.mp4" v duration) $(field "$R/$fresh.mp4" a duration)" ]

  # the re-rendered parts (from the render's own log), and the frames either side of them
  local windows inside="" joins=() j
  windows="$(parts "$x")"
  [ -n "$windows" ] || { bad "$x's log names no re-rendered part"; return; }
  while read -r a b; do
    inside="$inside || (NR > $a && NR <= $b)"
    [ "$a" -gt 0 ] && joins+=("$a")
    [ "$b" -lt "$total" ] && joins+=("$b")
  done <<<"$windows"
  inside="(${inside# || })"
  local count
  count="$(awk "END { for (NR = 1; NR <= $total; NR++) if $inside n++; print n + 0 }" /dev/null)"
  echo "    re-rendered: frames $(echo "$windows" | awk '{ printf "%s%d–%d", (NR > 1 ? ", " : ""), $1, $2 - 1 }') ($count of $total)"
  check "the re-rendered part is a part of the video, with a join to check" [ "$count" -lt "$total" -a "${#joins[@]}" -gt 0 ]

  # outside them the frames are the previous output's, bit for bit: the video was copied, not encoded again
  md5s "$x"; md5s "$prev"
  local moved
  moved="$(paste "$R/$x.md5" "$R/$prev.md5" | awk "\$1 != \$2 && !$inside { n++ } END { print n + 0 }")"
  check "the other $((total - count)) frames are $prev's bit for bit" [ "$moved" = 0 ]
  check "$x has $total pictures" [ "$(wc -l <"$R/$x.md5" | tr -d ' ')" = "$total" ]

  # against the fresh render, frame by frame
  ssim "$x" "$fresh" "$R/$x.ssim"
  local in out
  in="$(awk "$inside { n++; s += \$1; if (m == \"\" || \$1 < m) m = \$1 } END { printf \"%.5f %.5f\", m, s / n }" "$R/$x.ssim")"
  out="$(awk "!$inside { n++; s += \$1; if (m == \"\" || \$1 < m) m = \$1 } END { printf \"%.5f %.5f\", m, s / n }" "$R/$x.ssim")"
  check "SSIM against $fresh over the re-rendered part: min ${in% *}, mean ${in#* } (≥ $MIN_SSIM)" \
    awk -v m="${in% *}" -v min="$MIN_SSIM" 'BEGIN { exit !(m >= min) }'
  check "SSIM against $fresh over the rest: min ${out% *}, mean ${out#* } (≥ $MIN_SSIM)" \
    awk -v m="${out% *}" -v min="$MIN_SSIM" 'BEGIN { exit !(m >= min) }'

  # Around each join, 8 frames either side: a frame is the fresh render's same frame, not the one before or after.
  # Two encodes of one picture differ by more than two frames in which nothing moved, so a frame counts as
  # shifted when a neighbour matches it better by more than SHIFT, and as telling when its own frame matches it
  # better than a neighbour by more than that. A join with no telling frame (a still picture) proves nothing.
  for j in "${joins[@]}"; do
    local lo=$((j - 8)) hi=$((j + 7)) sel verdict
    [ "$lo" -lt 1 ] && lo=1
    [ "$hi" -gt $((total - 2)) ] && hi=$((total - 2))
    sel="between(n,$lo,$hi)"
    ssim "$x" "$fresh" "$R/$x.join$j.same" "$sel"
    ssim "$x" "$fresh" "$R/$x.join$j.before" "$sel" "between(n,$((lo - 1)),$((hi - 1)))"
    ssim "$x" "$fresh" "$R/$x.join$j.after" "$sel" "between(n,$((lo + 1)),$((hi + 1)))"
    verdict="$(paste "$R/$x.join$j.same" "$R/$x.join$j.before" "$R/$x.join$j.after" | awk -v lo="$lo" -v e="$SHIFT" '
      { hi = ($2 > $3 ? $2 : $3); low = ($2 < $3 ? $2 : $3)
        if (hi - $1 > e) wrong = wrong " " (lo + NR - 1)
        if ($1 - low > e) telling++ }
      END { printf "%d%s", telling, wrong }')"
    if [ "${verdict%% *}" = 0 ]; then
      echo "  – join at frame $j: nothing moves in frames ${lo}–${hi}, so a shifted frame would not show"
    else
      check "join at frame $j: frames ${lo}–${hi} are each their own frame of $fresh (${verdict%% *} of them tell)" \
        [ "$verdict" = "${verdict%% *}" ]
    fi
  done

  check "sound matches $fresh's" audio "$x" "$fresh" "${joins[@]}"
}

# ---------------------------------------------------------------------------------------------------------------
# the renders
# ---------------------------------------------------------------------------------------------------------------
echo "native-range-test: $SRC → $P${FAST:+ (--fast)}"
renders() {
motion render "$P" $FAST --engine=native
keep A
check "A's record names the native engine" grep -q '"engine":"native"' "$R/A.built.json"

cp "$R/script.edited" "$P/$SCRIPT"
motion render "$P" $FAST --changed --engine=native
keep B
grep -E "Re-rendering|widened|Splicing|re-encod|in full" "$LOG" | sed 's/^/    /'
check "--changed spliced (it did not render in full)" grep -q "Splicing" "$LOG"
check "--changed copied the video" grep -q "video copied" "$LOG"
check "--changed did not fall back to re-encoding" sh -c "! grep -q 're-encoding\|re-encodes' '$LOG'"

# the engine comes from the output's record when --engine is left out
motion render "$P" $FAST --range "$RANGE"
keep D
grep -E "Re-rendering|widened|Splicing|re-encod|in full" "$LOG" | sed 's/^/    /'
check "--range without --engine used the output's engine (native)" grep -q "studio-render\|rendered .* frames in" "$LOG"
check "--range copied the video" grep -q "video copied" "$LOG"

motion render "$P" $FAST --changed
check "--changed with nothing changed renders nothing" grep -q "Nothing changed" "$LOG"

motion render "$P" $FAST --engine=native
keep C
}
[ -n "$REUSE" ] || renders

compare B A C
compare D B C

# ---------------------------------------------------------------------------------------------------------------
# mixed engines: one output never changes engine piece by piece
# ---------------------------------------------------------------------------------------------------------------
if [ -n "$MIXED" ]; then
  mixed() {
    cp "$R/script.orig" "$P/$SCRIPT"
    motion render "$P" $FAST --engine=remotion
    keep R
    cp "$R/script.edited" "$P/$SCRIPT"
    motion render "$P" $FAST --changed --engine=native
    keep M
    motion render "$P" $FAST --range "$RANGE" --engine=remotion
    keep X
  }
  [ -s "$R/X.mp4" ] || mixed
  total="$(frames "$R/C.mp4")"
  # what the container says of the picture, without the encoder's own settings (the extradata)
  shape() { probe -select_streams v -show_entries stream=codec_name,profile,level,width,height,pix_fmt,color_range,time_base,r_frame_rate,duration -of compact=p=0 "$1" | sed 's/|*$//'; }

  echo "M: a Remotion render (R), the edit, then --changed --engine=native"
  grep -E "Re-rendering|widened|Splicing|encoded|in full" "$R/M.log" | sed 's/^/    /'
  check "R's record names Remotion" grep -q '"engine":"remotion"' "$R/R.built.json"
  check "--changed with the other engine renders in full" grep -q "engine changed (remotion → native): rendering in full" "$R/M.log"
  check "M's record names the native engine" grep -q '"engine":"native"' "$R/M.built.json"
  check "M's stream parameters are a native full render's (C's)" [ "$(vparams "$R/M.mp4")" = "$(vparams "$R/C.mp4")" ]
  check "$total frames, each once, 1/$FPS s apart" cadence "$R/M.mp4" "$total"
  ssim M C "$R/M.ssim"
  m="$(sort -n "$R/M.ssim" | head -1)"
  check "SSIM against C: min $m (≥ $MIN_SSIM)" awk -v m="$m" -v min="$MIN_SSIM" 'BEGIN { exit !(m >= min) }'
  check "sound matches C's" audio M C

  echo "X: --range $RANGE --engine=remotion into M, a native output"
  grep -E "Re-rendering|widened|Splicing|encoded|in full" "$R/X.log" | sed 's/^/    /'
  check "the pieces are not encoded alike, so the splice is one encode of the whole" grep -q "Splicing (one encode)" "$R/X.log"
  check "X's record still names the native engine, as most of X is" grep -q '"engine":"native"' "$R/X.built.json"
  check "$total frames, each once, 1/$FPS s apart" cadence "$R/X.mp4" "$total"
  check "the stream is shaped as a render's ($(shape "$R/X.mp4"))" [ "$(shape "$R/X.mp4")" = "$(shape "$R/C.mp4")" ]
  check "audio format is C's" [ "$(aparams "$R/X.mp4")" = "$(aparams "$R/C.mp4")" ]
  # Remotion's frames against the native engine's (a rounding step apart), each encoded twice
  ssim X C "$R/X.ssim"
  m="$(sort -n "$R/X.ssim" | head -1)"
  check "SSIM against C: min $m (≥ $MIN_MIXED)" awk -v m="$m" -v min="$MIN_MIXED" 'BEGIN { exit !(m >= min) }'
  # shellcheck disable=SC2046
  check "sound matches C's" audio X C $(parts X | awk -v t="$total" '{ if ($1 > 0) print $1; if ($2 < t) print $2 }')
fi

echo
if [ "$FAILS" -gt 0 ]; then
  echo "✗ $FAILS check(s) failed; the renders and logs are in $R"
  exit 1
fi
echo "✓ all checks passed"
if [ -n "$KEEP" ]; then echo "  kept: $WORK"; else rm -rf "$WORK"; fi
