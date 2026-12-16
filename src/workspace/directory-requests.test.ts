import { expect, it } from "vitest";
import type { DirectoryPageDto } from "../contracts/types";
import { DirectoryRequests } from "./directory-requests";

it("并发读取至多四个目录，已折叠分支不发起新查询，也不接收迟到数据", async () => {
  const active = new Map<number, (ok: boolean) => void>();
  const started: number[] = [];
  const finished: number[] = [];
  const failures: number[] = [];
  const queue = new DirectoryRequests(({ rootId }) => new Promise<DirectoryPageDto>((resolve, reject) => {
    const id = rootId!;
    started.push(id);
    active.set(id, ok => {
      active.delete(id);
      if (ok) resolve({ total: 0, documents: 0, items: [], limit: 50, offset: 0 });
      else reject(new Error("transient"));
    });
  }));
  const stop = Array.from({ length: 50 }, (_, rootId) => queue.request(
    { rootId, path: "", limit: 50, offset: 0 },
    () => finished.push(rootId),
    () => failures.push(rootId),
  ));
  await Promise.resolve();
  expect(started).toEqual([0, 1, 2, 3]);
  stop[1]!();
  stop[4]!();
  active.get(1)!(true);
  active.get(2)!(false);
  await Promise.resolve();
  expect(started).toEqual([0, 1, 2, 3, 5, 6]);
  while (active.size) {
    expect(active.size).toBeLessThanOrEqual(4);
    for (const complete of [...active.values()]) complete(true);
    await Promise.resolve();
  }
  expect(failures).toEqual([2]);
  expect(finished).toHaveLength(47);
  expect(finished).not.toContain(1);
  expect(started).not.toContain(4);
});
