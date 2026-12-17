import { BURST_PREVIEWS, PREVIEW_STRIDE } from "../render";

const EMPTY_LIMIT = 8;

export interface TurnPlan {
  next: number;
  at: number;
  misses: number;
  previews: boolean;
  exact: boolean;
  warm?: { probe: number; page: number };
  empty: number;
  reserve?: number[];
  draining?: boolean;
}

function isDense(pages: number, bytes: number) {
  return bytes > 32 * 1024 ** 2 && bytes / pages >= 128 * 1024;
}

// Once repeats are keeping up, use the available slots for exact tiles.
// Keep the full lead while a burst or a starvation reservation is active.
export function needsTurnPreviews(turn: TurnPlan) {
  return turn.previews && (!turn.exact || !!turn.reserve || turn.empty > 0);
}

// Called after recording the arriving page. During the first two misses
// only use the next page already requested for exact rendering.
export function planTurnWarmup(turn: TurnPlan, pages: number, bytes = 0) {
  if (turn.warm) return turn.warm;
  if (turn.exact && !turn.previews && turn.misses && isDense(pages, bytes)) {
    return { probe: turn.next, page: turn.next };
  }
}

// A byte-dense book can spend multiple frames fetching a page's resources
// before the first draw. Normally look four pages ahead for geometry and
// move the single text request two steps further out during a burst.
export function planTurn(previous: TurnPlan | undefined, from: number, to: number, at: number,
  pages: number, sourceBytes = 0, hadImage = true, furthestReady = false): TurnPlan | undefined {
  const step = to - from;
  const next = to + step;
  if (Math.abs(step) !== 1 || next < 1 || next > pages) return;
  const elapsed = previous?.next === to ? at - previous.at : Infinity;
  const misses = previous && elapsed < 50 ? previous.misses : 0;
  const burst = elapsed < 20;
  const dense = isDense(pages, sourceBytes);
  // At key repeat speed retain the exact next viewport. Only add previews
  // after two misses, and reset the history on pause or direction change.
  const previews = burst || (dense && misses >= 2);
  const probe = to + step * (BURST_PREVIEWS + 1);
  const page = burst ? probe + 2 * step : probe;
  const warm = dense && previews && page >= 1 && page <= pages ? { probe, page } : undefined;
  const empty = dense && previews && !hadImage ? Math.min(EMPTY_LIMIT, (previous?.empty ?? 0) + 1) : 0;
  const plan: TurnPlan = { next, at, misses, previews, exact: !burst, warm, empty };
  if (!dense || !previews) return plan;

  // When every draw is cancelled before it can finish, keep three specific
  // page numbers instead of replacing all work on each step. A completed
  // far preview with two full strides to spare means the bottleneck eased.
  // Let the committed targets arrive while returning slots to near pages.
  const prior = previous?.reserve;
  if (!prior && empty < EMPTY_LIMIT) return plan;
  const reserve = prior?.filter(n => (n - to) * step > 0) ?? [];
  const far = reserve.at(-1);
  const draining = previous?.draining || (furthestReady && far !== undefined &&
    (far - to) * step >= PREVIEW_STRIDE * 2);
  if (warm && !draining) {
    while (reserve.length < BURST_PREVIEWS) {
      const target = (reserve.at(-1) ?? to) + step * PREVIEW_STRIDE;
      if (target < 1 || target > pages) break;
      reserve.push(target);
    }
  }
  if (reserve.length) {
    plan.reserve = reserve;
    plan.draining = !!draining;
  }
  return plan;
}
