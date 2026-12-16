import type { ProgressDto } from "../contracts/types";
import type { ReadMode } from "../render";

export type ReadingPosition = { pageNo: number; scrollRatio: number; zoom: number; mode: ReadMode };
export type SavePosition = (position: ReadingPosition) => void | Promise<void>;
export type ReadProgress = (documentId: number) => Promise<ProgressDto | null>;

// AppShell outlives each open reader. A WAL read racing a previous session's
// save may see the old position, even if the save finishes before the read
// reply reaches us. Only outstanding IPC calls are retained, grouped by book.
export class ProgressTransfers {
  private lastWrite = 0;
  private pending = new Map<number, Set<{ value: ProgressDto; failed: boolean }>>();

  constructor(
    private load: ReadProgress,
    private submit: (value: ProgressDto) => Promise<void>,
  ) {}

  readonly read: ReadProgress = async documentId => {
    // Capture before starting the request. A rejected load must still reach
    // the reader's protection path, never silently initialize a blank record.
    const writes = this.pending.get(documentId);
    if (!writes) return this.load(documentId);
    const snapshot = Array.from(writes);
    const saved = await this.load(documentId);
    // Insertion order matches the strictly increasing request timestamps.
    // An unsuccessful last save can leave an earlier valid one still pending.
    const candidate = snapshot.reverse().find(attempt => !attempt.failed);
    if (!candidate) return saved;
    if (saved && Date.parse(saved.updatedAt) >= Date.parse(candidate.value.updatedAt)) return saved;
    return candidate.value;
  };

  async save(documentId: number, position: ReadingPosition): Promise<void> {
    // Separate two writes even when navigation and close share a millisecond.
    this.lastWrite = Math.max(this.lastWrite + 1, Date.now());
    const value = { documentId, ...position, updatedAt: new Date(this.lastWrite).toISOString() };
    const attempt = { value, failed: false };
    const writes = this.pending.get(documentId) ?? new Set<typeof attempt>();
    writes.add(attempt);
    this.pending.set(documentId, writes);
    try {
      await this.submit(value);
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
