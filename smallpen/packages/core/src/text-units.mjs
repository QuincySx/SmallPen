import { fail } from "./errors.mjs";

// The renderer uses a line-height ratio and letter spacing in pixels.
// Keep the authored units when the font size can change with a theme.
export const DEFAULT_FONT_SIZE = 14;
export const validFontSize = size => Number.isFinite(size) && size > 0;

function round4(value) {
  // A finite ratio can overflow during scaling, or round down to zero.
  const rounded = Math.round(value * 10000) / 10000;
  return Number.isFinite(rounded) && rounded !== 0 ? rounded : value;
}

export function resolveTextUnits(style, { lineHeightPx, letterSpacingEm }, report = fail) {
  const size = style.fontSize ?? DEFAULT_FONT_SIZE;
  if (!validFontSize(size)) return report("invalid_text_style", "Font size must be a positive number in pixels.");
  if (lineHeightPx !== undefined) {
    const ratio = lineHeightPx / size;
    if (!(ratio > 0 && Number.isFinite(ratio)))
      return report("invalid_text_style", "Line height cannot be represented at this font size.");
    style.lineHeight = round4(ratio);
  }
  if (letterSpacingEm !== undefined) {
    const spacing = letterSpacingEm * size;
    if (!Number.isFinite(spacing))
      return report("invalid_text_style", "Letter spacing cannot be represented at this font size.");
    style.letterSpacing = round4(spacing);
  }
}

// An editor can replace a computed value without updating its source unit.
// Respect that change on the next theme switch and when saving the package.
export function currentTextUnits(style) {
  if (style.lineHeightPx === undefined && style.letterSpacingEm === undefined) return {};
  const expected = { fontSize: style.fontSize };
  resolveTextUnits(expected, style);
  return {
    lineHeightPx: style.lineHeight === expected.lineHeight ? style.lineHeightPx : undefined,
    letterSpacingEm: style.letterSpacing === expected.letterSpacing ? style.letterSpacingEm : undefined,
  };
}
