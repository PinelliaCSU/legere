export const BURST_PREVIEWS = 3;

export interface TurnPlan {
  next: number;
  at: number;
  misses: number;
  previews: boolean;
  exact: boolean;
  warm?: { probe: number; page: number };
}

// A byte-dense book can spend multiple frames fetching a page's resources
// before the first draw. Geometry still stops at four pages, previews at
// three. Move the single text request two steps further out during a burst.
export function planTurn(previous: TurnPlan | undefined, from: number, to: number, at: number,
  pages: number, sourceBytes = 0): TurnPlan | undefined {
  const step = to - from;
  const next = to + step;
  if (Math.abs(step) !== 1 || next < 1 || next > pages) return;
  const elapsed = previous?.next === to ? at - previous.at : Infinity;
  const misses = previous && elapsed < 50 ? previous.misses : 0;
  const burst = elapsed < 20;
  const dense = sourceBytes > 32 * 1024 ** 2 && sourceBytes / pages >= 128 * 1024;
  // At key repeat speed retain the exact next viewport. Only add previews
  // after two misses, and reset the history on pause or direction change.
  const previews = burst || (dense && misses >= 2);
  const probe = to + step * (BURST_PREVIEWS + 1);
  const page = burst ? probe + 2 * step : probe;
  const warm = dense && previews && page >= 1 && page <= pages ? { probe, page } : undefined;
  return { next, at, misses, previews, exact: !burst, warm };
}
