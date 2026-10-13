import { describe, expect, it } from 'vitest';
import { MARK_COLORS, markClass, markRules, swatchClass } from '../src/marks';

describe('row marks', () => {
  it('emits a rule for every colour the webview can apply', () => {
    // The stylesheet and the classes are generated from one list precisely so
    // that a colour cannot exist on one side and not the other.
    const css = markRules();
    for (let index = 0; index < MARK_COLORS.length; index++) {
      expect(css).toContain(`tr.${markClass(index)} td {`);
      expect(css).toContain(`.${swatchClass(index)} {`);
    }
  });

  it('names each colour from the chart palette the editor defines', () => {
    const css = markRules();
    for (const color of MARK_COLORS) expect(css).toContain(`var(--vscode-charts-${color})`);
  });

  it('tints a row rather than filling it, so the row stays readable', () => {
    // The swatch in the palette is the colour neat; the row behind text never
    // is. Every rule that paints a row has to go through the mix.
    const rows = markRules().split('\n').filter(rule => rule.startsWith('tr.'));
    expect(rows).toHaveLength(MARK_COLORS.length * 2);
    for (const rule of rows) expect(rule).toContain('color-mix(in srgb,');
  });
});
