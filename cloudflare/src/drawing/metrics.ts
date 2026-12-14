/**
 * Excalidraw measures text with a canvas, which Workers don't have. This
 * measures it from Excalifont's glyph advance widths instead (per 1000 em,
 * made from the font files in packages/excalidraw/fonts/Excalifont), so
 * labels wrap and boxes grow on the server about as they do in the app.
 * Kerning isn't counted, so a wrap can differ slightly.
 */

import * as X from "../engine/excalidraw.gen.mjs";
import advances from "../engine/excalifont-metrics.json";

const table = advances as Record<string, number>;

X.setCustomTextMetricsProvider({
  getLineWidth(text: string, fontString: string) {
    const size = parseFloat(fontString) || 20;
    let width = 0;
    for (const char of text) {
      const code = char.codePointAt(0)!;
      // glyphs Excalifont lacks (CJK, emoji) are about a full em wide
      width += ((table[code] ?? (code > 0x2e7f ? 1000 : 500)) / 1000) * size;
    }
    return width;
  },
});
