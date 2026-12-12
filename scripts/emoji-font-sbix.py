# /// script
# requires-python = ">=3.10"
# dependencies = ["fonttools==4.*"]
# ///
"""Make src/renderer/fonts/NotoColorEmoji-sbix.ttf: Noto Color Emoji with its PNGs moved from CBDT into sbix.

Chrome draws CBDT, but Skia on macOS reads fonts through CoreText, which will not load a CBDT font (and loads
COLRv1 but draws nothing). sbix is drawn by CoreText, by FreeType (Linux) and by Chrome, so one file serves
both renderers everywhere (docs/fonts.md). The bitmaps are Google's, byte for byte; only the container changes,
plus a glyf table whose two ink-less points per glyph give each bitmap its bounds (CoreText clips to them), and
an em the bitmap's width, so an emoji is 1 em wide as the system emoji fonts' are (upstream: 1.245 em).

    uv run scripts/emoji-font-sbix.py [<NotoColorEmoji.ttf>] [<out.ttf>]

With no input it downloads the pinned upstream file (NOTO_COMMIT) and checks its hash.
"""

import hashlib
import sys
import tempfile
import urllib.request
from pathlib import Path

from fontTools.ttLib import TTFont, newTable
from fontTools.ttLib.tables import sbixGlyph, sbixStrike, ttProgram
from fontTools.ttLib.tables._g_l_y_f import Glyph, GlyphCoordinates

NOTO_COMMIT = "99701e07d3d1fe1bdbcdb14964547f0fd592966f"  # googlefonts/noto-emoji, Version 2.057 (2026-09-11)
NOTO_URL = f"https://raw.githubusercontent.com/googlefonts/noto-emoji/{NOTO_COMMIT}/2D/fonts/NotoColorEmoji.ttf"
NOTO_SHA256 = "15671215ab769fdc7162a045d56fd7d7e477c51b04e6b3c761d914d8fdd6cc44"
FAMILY = "Studio Noto Emoji"  # a modified version gets its own name (OFL 1.1, condition 3, in spirit)


def convert(src: Path, out: Path) -> None:
    f = TTFont(str(src), recalcTimestamp=False)  # the same input gives the same bytes
    strike_data = f["CBDT"].strikeData[0]
    ppem = f["CBLC"].strikes[0].bitmapSizeTable.ppemY
    upm = f["head"].unitsPerEm
    order = f.getGlyphOrder()
    k = upm / ppem

    sbix = newTable("sbix")
    sbix.version, sbix.flags, sbix.strikes = 1, 1, {}
    strike = sbixStrike.Strike(ppem=ppem, resolution=72)
    glyf = newTable("glyf")
    glyf.glyphs, glyf.glyphOrder = {}, order
    for name in order:
        glyf.glyphs[name] = Glyph()
        b = strike_data.get(name)
        if b is None:
            continue
        m = b.metrics
        # two one-point contours at the bitmap's corners: no ink, but the bounds the bitmap is placed in
        g = Glyph()
        g.numberOfContours = 2
        g.coordinates = GlyphCoordinates(
            [
                (round(m.BearingX * k), round((m.BearingY - m.height) * k)),
                (round((m.BearingX + m.width) * k), round(m.BearingY * k)),
            ]
        )
        g.endPtsOfContours, g.flags = [0, 1], bytearray([1, 1])
        g.program = ttProgram.Program()
        g.program.fromBytecode(b"")
        glyf.glyphs[name] = g
        # placed by the glyf bounds (offset 0), as Apple's own sbix fonts are
        strike.glyphs[name] = sbixGlyph.Glyph(
            glyphName=name, graphicType="png ", imageData=b.imageData, originOffsetX=0, originOffsetY=0
        )
    sbix.strikes[ppem] = strike
    # One em = the bitmap's width (136 px), as Apple Color Emoji's: an emoji takes 1 em instead of Noto's 1.245,
    # so a caption laid out over the system emoji before keeps its line breaks. Every metric is in font units, so
    # scaling the em scales the font as a whole; the strike says how many of its pixels make the new em.
    em_px = max(strike_data[n].metrics.width for n in strike.glyphs)
    f["head"].unitsPerEm = round(upm * em_px / ppem)
    strike.ppem = em_px
    sbix.strikes = {em_px: strike}

    del f["CBDT"], f["CBLC"]
    f["sbix"], f["glyf"], f["loca"] = sbix, glyf, newTable("loca")
    f["head"].glyphDataFormat = 0
    for rec in f["name"].names:
        if rec.nameID in (1, 16):
            rec.string = FAMILY
        elif rec.nameID == 4:
            rec.string = f"{FAMILY} Regular"
        elif rec.nameID == 6:
            rec.string = FAMILY.replace(" ", "") + "-Regular"
    f.save(str(out))
    print(f"{out}: {len(strike.glyphs)} bitmaps, {em_px} px to the em, {out.stat().st_size / 1e6:.1f} MB")


def main() -> None:
    root = Path(__file__).resolve().parent.parent
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else root / "src/renderer/fonts/NotoColorEmoji-sbix.ttf"
    if len(sys.argv) > 1:
        convert(Path(sys.argv[1]), out)
        return
    with tempfile.TemporaryDirectory() as d:
        src = Path(d) / "NotoColorEmoji.ttf"
        urllib.request.urlretrieve(NOTO_URL, src)
        got = hashlib.sha256(src.read_bytes()).hexdigest()
        if got != NOTO_SHA256:
            sys.exit(f"{NOTO_URL}: sha256 {got}, expected {NOTO_SHA256}")
        convert(src, out)


if __name__ == "__main__":
    main()
