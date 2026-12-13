# Animated charts

Bar and line charts that draw on as the speaker talks, then light up one row or point on a spoken word: `chart`
is a verb like `type`, with its data in the cue or in a CSV next to the script. Only the native engine draws it
(the default; Remotion leaves it out and says so).

```
Hey, **every September I race my friend Malcolm in a trail race and every year consistently he has beat me.**
> [1]: chart line "Year | Adam | Malcolm / 2019 | 2:58 | 2:49 / 2020 | 2:55 | 2:47 / 2021 | 2:51 | 2:45" time=h:mm title="Trail race finish times" sub="Lower is faster" highlight=Malcolm at=consistently
```

A worked example, three charts on the 33 s webcam promo:
[`examples/kubecon-promo/kubecon-charts.md`](../examples/kubecon-promo/kubecon-charts.md).

This is #7 in the effects catalog (`~/para/projects/studio-next/research/r16-effects-catalog.md`, build sketch 8).
The look comes from the catalog's chart references: Johnny Harris's full-width highlight band on a paper card,
Mrwhosetheboss's thin glowing lines with their names on the lines and a dot leading the draw, MKBHD's slim bars
with the value at the tip, and Matt D'Avella's curve drawing on over a quiet grid.

## Writing a chart

`chart bar` or `chart line`, then the data. A range anchor (several bold words) is the natural length; a point
anchor holds 6 s; `dur=` and `pad=` work as on any overlay. Captions are hidden while a chart is up.

**Pairs**, one series: `label=value`, rows separated by ` / ` (spaces round it). The last `=` splits, so a label
may hold spaces.

```
> [1]: chart bar "On demand=31% / Daily=27% / Weekly=22% / Monthly=20%" title="How often teams deploy"
```

**A small table**, several series (a line each): cells separated by `|`, the first row the header, the first
column the labels along x. A blank cell is a gap in that line.

```
> [1]: chart line "Year | Adam | Malcolm / 2019 | 2:58 | 2:49 / 2020 | 2:55 | 2:47" time=h:mm
```

**A CSV** next to the script (from the project root, else under `media/`, as any media path), in the same shape as
the table: a header row, then a row per category. `#` lines are comments; quote a cell that holds a comma.

```
> [1]: chart line race.csv time=h:mm highlight=Malcolm at=consistently
```

The compile reads the file, so the numbers are in the timeline and the lock, and a changed CSV changes the
composition.

**Values** are written as they should read: `58%`, `$1.2M`, `12,400`, `3.5x`. A table takes its prefix, suffix,
decimals and thousands commas from the values written, and count-ups and axis ticks follow them. Clock times are
`h:mm:ss`, or two parts read as `m:ss` (`time=h:mm` reads them as hours and minutes).

## Arguments

| Argument     | Does                                                                                                                         |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `title=`     | the card's heading. One line, shrunk to fit, else split into the two most even lines                                         |
| `sub=`       | a small line under it: the units, the source                                                                                 |
| `highlight=` | the row (a bar, a point along x) or, on a line chart, the series to accent. One the data does not have is a compile error     |
| `at=`        | the spoken word the highlight lands on, looked for forward from the chart's start; or seconds into the chart (`at=2.5`). One that lands after the chart ends is a compile error. Without it, the highlight comes 0.35 s after the build settles |
| `place=`     | `auto` (the default: beside the head, on the side with more room), `left`, `right`, or `full`, a card over the whole frame    |
| `theme=`     | `dark` (the default) or `light`                                                                                              |
| `accent=`    | the accent colour; the project theme's accent otherwise                                                                      |
| `dir=`       | bars: `rows` (horizontal, the default) or `columns`                                                                          |
| `numbers=`   | `sans` (Montserrat with tabular figures, the default) or `mono` (JetBrains Mono)                                             |
| `zero=on`    | a line chart's value axis starts at zero (bars always do; a line otherwise fits its data)                                    |
| `draw=`      | the draw-on, seconds: each bar's grow (0.7 s) or the whole line (1.6 s)                                                      |
| `time=`      | `h:mm` or `m:ss`: how two-part clock times read                                                                              |

## How it moves

Seconds from the chart's start (`CHART_T` in `src/compositor/chart.ts`, one place for the numbers):

- **Card:** fades in over 0.3 s. Beside the head it grows from 96%; a full card pushes in 2.5% over its life. It
  fades out over its last 0.3 s, as one layer, so nothing inside it shows through anything else.
- **Title:** rises in out of a fade from 0.08 s (0.4 s), the sub line from 0.18 s.
- **Axis:** from 0.24 s (0.35 s). Bars get a baseline and a faint track; a line chart gets four or five round
  ticks with hairline gridlines and its x labels, as many as fit, always the first and last.
- **Bars:** grow from zero from 0.42 s, 0.07 s apart, each over 0.7 s, ease-out. The value rides the bar's tip and
  counts up with it, in tabular figures so its width never jitters; it lands on the value as written.
- **Lines:** draw on left to right from 0.45 s over 1.6 s, ease-in-out, all series together, a dot leading each
  (with a glow on dark). The area under the main series (the highlighted one, else the first) follows. Each
  series' name appears at the start of its line as it sets off (the top line's above it, the others below), and
  its last value beside the end dot as the sweep arrives.
- **Highlight** (0.35 s): the rest dims to grey. A highlighted bar keeps the accent, glows on dark, and a band
  wipes in behind its row; its value pops. A highlighted point gets a guide line drawn down, a ring on each
  series, and the values in chips the series' colour. A highlighted series thickens and keeps its colour while
  the others fade back.

## Placement

Beside the head, the card goes in the clear room on one side of the face boxes over the chart (the face samples
of every recording, mapped through the picture on screen, as editorial type reads them), between 34% and 44% of the
frame's width, centred a little below the eyes. A room narrower than that lets the card overlap the shoulder
rather than shrink the type past reading. The place is chosen once per chart, so nothing follows the head. A
portrait frame has no room beside a head: the card goes across the lower part of the frame, from 52% of the
height, or from under the chin when the face reaches lower (a close webcam take cropped to 9:16), shortened to fit.
`place=full` is a card over the whole frame, for a chart that should have the viewer's full attention.

Type sizes are of the frame's short side, so a chart reads the same at any output size. On a 1080-tall frame,
the full card's title is 58 px and its labels and values 36 px; beside the head, 46 px and 36 px, with ticks and
sub lines at 30 px: a first cut at 24 px ticks scored 2–3 of 5 for phone readability with a blind judge.

## Look

Dark is a near-black panel (`#111319` at 93%) with off-white type; light is a warm paper (`#F5F3EE`) with ink.
Labels are Montserrat SemiBold, values Bold, ticks Medium, titles Bold. Gridlines are hairlines at 7.5%. A line
chart's second and third series are a coral and a cyan (dark) or a vermilion and a teal (light) beside the
accent. `CHART_THEMES` and `CHART_FONTS` in `src/compositor/chart.ts`.

## How it is drawn

- **Compile** (`src/verbs-chart.ts`): the cue becomes a `chart` action holding the table; a CSV is read by
  `stampChartData` (`src/compiler/chart-data.ts`) after the shots are stamped. `highlight=` is checked against
  the table there.
- **Plan** (`src/planner/chart-block.ts`): the face samples over the chart, and the composition time of the `at=`
  word.
- **Shape** (`src/compositor/chart-shape.ts`): before the draw list is written (render, stills and the native
  preview), every run of text the chart can show is shaped by `studio-render --shape`, every count-up string
  included, with the OpenType `tnum` feature for numbers.
- **Evaluate** (`src/compositor/chart.ts`, geometry in `chart-layout.ts`): the scene is laid out once per chart;
  each frame is fills (the card, bars, gridlines, dots, chips), text runs, and `path` ops for the lines and areas.
- **Render** (`renderer/src/path.rs`): a `path` op is a polyline the compositor has already smoothed (a monotone
  cubic, so a curve never invents a peak) and trimmed to the sweep: the renderer strokes it with round caps and
  joins, or fills it with a flat colour or a vertical ramp, optionally blurred for the glow.

Tests: `tests/charts.test.ts`, and the path op's parse in `renderer/src/drawlist.rs`.

Not done yet: negative values, stacked or grouped bars, a log axis, and an SFX tick under the count-up.
