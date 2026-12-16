// A 12,000-page book at 400% exceeds the browser's maximum layout height.
// Keep the DOM in a smaller span, in CSS pixels. PageIndex, search and raster
// planning continue to use full document coordinates.
// Below 2^23 device pixels at 200% DPI, retaining subpixel precision for
// both composited slots and the native scroll position.
export const MAX_DOM_HEIGHT = 4_000_000;

export class ScrollWindow {
  private extra = 0;
  private last = 0;
  offset = 0;

  get overflow() { return this.extra; }

  read(scrollTop: number, maxScroll: number, viewport: number) {
    if (this.extra === 0) return scrollTop;
    // Dragging the thumb or going to an endpoint must cover the whole book.
    // Regular wheels, key steps and small trackpad deltas remain 1:1.
    if (maxScroll > 0 && scrollTop !== this.last &&
        (scrollTop <= 0 || scrollTop >= maxScroll - 1 || Math.abs(scrollTop - this.last) > 2 * viewport)) {
      return scrollTop + Math.round(this.extra * Math.max(0, Math.min(1, scrollTop / maxScroll)));
    }
    return scrollTop + this.offset;
  }

  project(total: number, logicalTop: number, viewport: number) {
    const extent = Math.min(MAX_DOM_HEIGHT, total);
    this.extra = total - extent;
    const ratio = logicalTop / Math.max(1, total - viewport);
    this.offset = Math.round(this.extra * Math.max(0, Math.min(1, ratio)));
    return extent;
  }

  positioned(scrollTop: number) {
    this.last = scrollTop;
  }
}
