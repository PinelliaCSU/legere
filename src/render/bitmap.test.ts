import { expect, it } from "vitest";
import { releaseDetachedBitmap, retireBitmap } from "./bitmap";

it("keeps a visible raster until it is detached and evicted in either order", () => {
  for (const first of ["detach", "evict"]) {
    const canvas = { width: 1536, height: 1024, isConnected: true };
    const bitmap = canvas as HTMLCanvasElement;
    if (first === "detach") {
      canvas.isConnected = false;
      releaseDetachedBitmap(bitmap);
      expect(canvas.width).toBe(1536);
      retireBitmap(bitmap);
    } else {
      retireBitmap(bitmap);
      expect(canvas.width).toBe(1536);
      canvas.isConnected = false;
      releaseDetachedBitmap(bitmap);
    }
    expect([canvas.width, canvas.height]).toEqual([0,0]);
  }
});
