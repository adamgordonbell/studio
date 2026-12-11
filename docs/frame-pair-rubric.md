# Frame-pair judge: is the remake the same video?

For an agent judging a rebuild against a reference (give it this file and the pair images).
Pairs come from `studio compare <script> <seconds>` (or `filmstrip`), which reads the reference at
`reference/<script>.mp4`: each image shows one moment twice, **LEFT = the rebuild**, **RIGHT = the reference**.
Both come from the same footage and script; they draw their graphics different ways. The goal is that a viewer could
not tell which is which. Read every pair image with the Read tool (they are PNG files) before scoring.

Score each pair 0-3 on each dimension:

1. **content**: the same things are on screen (same panel/card present or absent, same title, same list items
   revealed, same person/screen footage, corner camera present or absent).
2. **layout**: positions and sizes match: where the split between panel and video falls, text position and size,
   margins, rounded vs square corners, how the person is framed/cropped in their part of the frame.
3. **style**: fonts and weights, colours, opacity/translucency, blur, bullets/numbers, decorative shapes.
4. **timing**: the two are at the same point of any animation or transition (an item that has appeared on one
   side but not the other, a panel mid-slide on one side and settled on the other, a cut that has happened on one
   side only).
5. **captions**: subtitles are present/absent on both, same words, same position and styling.

Scale: 3 = indistinguishable at a glance; 2 = small difference a careful viewer would spot; 1 = obvious
difference; 0 = different thing on screen.

Known and accepted (do not mark down, but do mention if you see it):

- Sub-frame differences in the person's mouth/eyes or in faint footage seen through a dark panel (the frames can
  be one frame apart).

Output exactly this, nothing else:

```
PAIR <seconds>: content=N layout=N style=N timing=N captions=N | <one line: the most visible difference, or "match">
...one line per pair, in time order...

OVERALL: <mean of all scores, 2 decimals>
TOP FIXES (most visible first, max 8):
1. <what differs, at which times, and precisely how (direction, rough pixels or fraction of the frame, colour, which side has what)>
...
```

Be concrete and literal about what you see. Do not guess at causes or suggest code.
