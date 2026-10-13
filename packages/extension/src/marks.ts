/**
 * Row marks.
 *
 * A wide result is read by scrolling sideways, and the row you were reading in
 * the last column is not the row you come back to in the first one. A mark is
 * how a row stays findable across that trip. Several colours, because the
 * question is usually "which of these three" rather than "where is this one".
 *
 * The palette is shared between the stylesheet the panel emits and the webview
 * that puts the classes on, so neither can end up with a colour the other does
 * not know about. The colours come from the editor's own chart palette: they
 * are defined in every theme and are chosen to be distinguishable.
 */

export const MARK_COLORS = ['yellow', 'green', 'blue', 'red', 'purple', 'orange'] as const;

export type MarkColor = typeof MARK_COLORS[number];

/** Class that tints a marked row. */
export function markClass(index: number): string {
  return `mark-${String(index)}`;
}

/** Class that fills a palette swatch. */
export function swatchClass(index: number): string {
  return `swatch-${String(index)}`;
}

/**
 * The tint rules, one set per colour.
 *
 * Mixed with transparent rather than used neat: a mark has to say which row
 * this is without making the row harder to read than the ones around it, and
 * it has to do that over the editor's background, whatever that is.
 */
export function markRules(): string {
  return MARK_COLORS.map((color, index) => {
    const chart = `var(--vscode-charts-${color})`;
    return [
      `tr.${markClass(index)} td { background: color-mix(in srgb, ${chart} 22%, transparent); }`,
      `tr.${markClass(index)}:hover td { background: color-mix(in srgb, ${chart} 34%, transparent); }`,
      `.${swatchClass(index)} { background: ${chart}; }`,
    ].join('\n');
  }).join('\n');
}
