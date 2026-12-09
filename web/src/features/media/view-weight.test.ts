import { describe, expect, it } from 'vitest';
import { VIEW_AUTORUN_LIMIT, viewWaitsForTap } from './view-weight';

describe('viewWaitsForTap', () => {
  it('runs a small self-contained view at once', () => {
    expect(viewWaitsForTap('<div class="mock">hi</div><script>document.body.dataset.ok = "1"</script>')).toBe(false);
  });

  it('holds a view over the size limit', () => {
    expect(viewWaitsForTap('x'.repeat(VIEW_AUTORUN_LIMIT))).toBe(false);
    expect(viewWaitsForTap('x'.repeat(VIEW_AUTORUN_LIMIT + 1))).toBe(true);
  });

  it('holds a view that loads an external script', () => {
    expect(viewWaitsForTap('<script src="https://cdn.plot.ly/plotly-2.35.2.min.js"></script>')).toBe(true);
    expect(viewWaitsForTap("<SCRIPT type='text/javascript' SRC='https://x/y.js'></SCRIPT>")).toBe(true);
  });

  it('does not mistake script text or data attributes for an external script', () => {
    expect(viewWaitsForTap('<script>const s = "src=";</script><img data-src="a.png">')).toBe(false);
  });
});
