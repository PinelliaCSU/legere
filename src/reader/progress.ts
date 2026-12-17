import type { ProgressDto } from "../contracts/types";
import type { ReadMode } from "../render";

export type ReadingPosition = { pageNo: number; scrollRatio: number; zoom: number; mode: ReadMode };
export type SavePosition = (position: ReadingPosition) => void | Promise<void>;
export type ReadProgress = (documentId: number) => Promise<ProgressDto | null>;

type WriteAttempt = { value: ProgressDto | Promise<ProgressDto>; failed: boolean };
const LAST_SQLITE_TIME = Date.parse("9999-12-31T23:59:59.999Z");

function progressTime(saved: ProgressDto | null): number {
  // Match the repository's treatment of dirty v1 values such as "now".
  if (!saved || !/^\d{4}-\d{2}-\d{2}/.test(saved.updatedAt)) return 0;
  return Date.parse(saved.updatedAt) || 0;
}

// AppShell outlives each open reader. A WAL read racing a previous session's
// save may see the old position, even if the save finishes before the read
// reply reaches us. Retain positions only while IPC calls are outstanding.
export class ProgressTransfers {
  private lastWrite = 0;
  private pending = new Map<number, Set<WriteAttempt>>();
  private clocks = new Map<number, number | Promise<number>>();

  constructor(
    private load: ReadProgress,
    private submit: (value: ProgressDto) => Promise<void>,
  ) {}

  // A v1 clock may have been corrected since the previous save. Only this
  // book can inherit that time. A new open supersedes any older observation.
  private remember(documentId: number, time: number | Promise<number>) {
    if (typeof time === "number") {
      if (time > this.lastWrite && time >= Date.now()) this.clocks.set(documentId, time);
      else this.clocks.delete(documentId);
      return;
    }
    this.clocks.set(documentId, time);
    void time.then(stamp => {
      if (this.clocks.get(documentId) === time) this.remember(documentId, stamp);
    });
  }

  readonly read: ReadProgress = documentId => {
    const opening = this.readSnapshot(documentId);
    this.remember(documentId, opening.then(progressTime, () => 0));
    return opening;
  };

  private async readSnapshot(documentId: number): Promise<ProgressDto | null> {
    // Capture before starting the request. A rejected load must still reach
    // the reader's protection path, never silently initialize a blank record.
    const writes = this.pending.get(documentId);
    if (!writes) return this.load(documentId);
    const snapshot = Array.from(writes);
    const saved = await this.load(documentId);
    // Insertion order matches the strictly increasing request timestamps.
    // An unsuccessful last save can leave an earlier valid one still pending.
    for (const attempt of snapshot.reverse()) {
      // Wait only for timestamp assignment, never for the SQLite write.
      const value = await attempt.value;
      if (attempt.failed) continue;
      return progressTime(saved) >= Date.parse(value.updatedAt) ? saved : value;
    }
    return saved;
  }

  async save(documentId: number, position: ReadingPosition): Promise<void> {
    // Separate two writes even when navigation and close share a millisecond.
    const requested = this.lastWrite = Math.max(this.lastWrite + 1, Date.now());
    // An explicit jump may be positioned before its progress read finishes.
    // Capture only the clock already known or requested at save time. A later
    // read must never promote an older save above a newer external change.
    const floor = this.clocks.get(documentId) ?? 0;
    const next = (time: number) => Math.min(LAST_SQLITE_TIME, Math.max(requested, time + 1));
    const stamp = typeof floor === "number" ? next(floor) : floor.then(next);
    this.remember(documentId, stamp);
    const dated = (ms: number): ProgressDto => ({ documentId, ...position, updatedAt: new Date(ms).toISOString() });
    const value = typeof stamp === "number" ? dated(stamp) : stamp.then(dated);
    const attempt = { value, failed: false };
    const writes = this.pending.get(documentId) ?? new Set<typeof attempt>();
    writes.add(attempt);
    this.pending.set(documentId, writes);
    try {
      await this.submit(value instanceof Promise ? await value : value);
    } catch (error) {
      attempt.failed = true;
      throw error;
    } finally {
      writes.delete(attempt);
      if (!writes.size) this.pending.delete(documentId);
    }
  }
}

// Belongs to one open session. Superseded replies cannot approve a newer
// write, suppress a retry, or report an error against the next position.
export class ProgressWriter {
  private confirmed?: string;
  private pending?: { key: string };

  async save(value: ReadingPosition, submit: SavePosition, report: (failed: boolean) => void) {
    const key = [value.pageNo, value.scrollRatio, value.zoom, value.mode].join("/");
    if (this.pending?.key === key || (!this.pending && this.confirmed === key)) return;
    const attempt = { key };
    this.pending = attempt;
    // A different in-flight write might already have replaced this row.
    this.confirmed = undefined;
    try {
      await submit(value);
    } catch {
      if (this.pending === attempt) {
        this.pending = undefined;
        report(true);
      }
      return;
    }
    if (this.pending === attempt) {
      this.pending = undefined;
      this.confirmed = key;
      report(false);
    }
  }
}
