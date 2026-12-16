import type { DirectoryPageDto, DirectoryQuery } from "../contracts/types";

// A page of roots can expand 50 branches at once. Bound child IPC and let
// a collapsed or replaced branch withdraw before it starts SQLite work.
export class DirectoryRequests {
  private running = 0;
  private pending = new Set<() => Promise<void>>();

  constructor(private readonly read: (query: DirectoryQuery) => Promise<DirectoryPageDto>) {}

  request(query: DirectoryQuery, ready: (page: DirectoryPageDto) => void, failed: () => void): () => void {
    let current = true;
    const start = async () => {
      this.running++;
      try {
        const result = await this.read(query);
        if (current) ready(result);
      } catch {
        if (current) failed();
      } finally {
        this.running--;
        this.pump();
      }
    };
    this.pending.add(start);
    queueMicrotask(() => this.pump());
    return () => {
      current = false;
      this.pending.delete(start);
    };
  }

  private pump(): void {
    while (this.running < 4 && this.pending.size > 0) {
      const start = this.pending.values().next().value!;
      this.pending.delete(start);
      void start();
    }
  }
}
