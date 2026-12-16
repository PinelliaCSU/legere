// Eviction can happen before the next React commit replaces an old raster.
// Release it on detach. Canvases merely unmounted by virtualization may still
// belong to the LRU and must keep their pixels for the next visit.
const retired = new WeakSet<HTMLCanvasElement>();

export function retireBitmap(canvas: HTMLCanvasElement) {
  retired.add(canvas);
  releaseDetachedBitmap(canvas);
}

export function releaseDetachedBitmap(canvas: HTMLCanvasElement) {
  if (!canvas.isConnected && retired.delete(canvas)) canvas.width = canvas.height = 0;
}
