import { expect, it, vi } from "vitest";
import type { ProgressDto } from "../contracts/types";
import { ProgressTransfers, ProgressWriter, type ReadingPosition } from "./progress";

const position: ReadingPosition = { pageNo: 900, scrollRatio: 0.75, zoom: 1.5, mode: "single" };
const original: ProgressDto = {
  ...position, documentId: 7, pageNo: 2, updatedAt: "2020-01-01T00:00:00Z",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

it("reopens A without waiting for its write or supplying its progress to B", async () => {
  const write = deferred<void>();
  const transfers = new ProgressTransfers(async () => null, () => write.promise);
  const saving = transfers.save(7, position);
  expect(await transfers.read(8)).toBeNull();
  expect(await transfers.read(7)).toMatchObject({ documentId: 7, ...position });
  write.resolve();
  await saving;
  // Once settled, all later requests use the database, including missing rows.
  expect(await transfers.read(7)).toBeNull();
});

it("remembers the in-flight position across a late response from an older WAL snapshot", async () => {
  const read = deferred<ProgressDto>();
  const transfers = new ProgressTransfers(() => read.promise, async () => {});
  const saving = transfers.save(7, position);
  const reopening = transfers.read(7);
  await saving;
  read.resolve(original);
  expect(await reopening).toMatchObject(position);
});

it("preserves newer external changes and lets a read failure reach the reader protection", async () => {
  const write = deferred<void>();
  const future = { ...original, updatedAt: "2099-12-31T23:59:59Z" };
  const load = vi.fn().mockResolvedValueOnce(future).mockRejectedValueOnce(new Error("offline"));
  const transfers = new ProgressTransfers(load, () => write.promise);
  const saving = transfers.save(7, position);
  expect(await transfers.read(7)).toEqual(future);
  await expect(transfers.read(7)).rejects.toThrow("offline");
  write.resolve();
  await saving;
});

it("a rejected candidate does not replace a valid read or get cached for the next open", async () => {
  const read = deferred<ProgressDto>();
  const write = deferred<void>();
  const transfers = new ProgressTransfers(() => read.promise, () => write.promise);
  const saving = transfers.save(7, position);
  const reopening = transfers.read(7);
  write.reject(new Error("busy"));
  await expect(saving).rejects.toThrow("busy");
  read.resolve(original);
  expect(await reopening).toEqual(original);
  expect(await transfers.read(7)).toEqual(original);
});

it("a superseded completion cannot release the latest write on the same book", async () => {
  const first = deferred<void>(), second = deferred<void>();
  const submitted: ProgressDto[] = [];
  const transfers = new ProgressTransfers(async () => original, value => {
    submitted.push(value);
    return submitted.length === 1 ? first.promise : second.promise;
  });
  const early = transfers.save(7, position);
  const late = transfers.save(7, { ...position, pageNo: 901 });
  first.resolve();
  await early;
  expect(Date.parse(submitted[1]!.updatedAt)).toBeGreaterThan(Date.parse(submitted[0]!.updatedAt));
  expect((await transfers.read(7))?.pageNo).toBe(901);
  second.resolve();
  await late;
});

it("a failed final save does not hide an earlier write that has not reached SQLite", async () => {
  const first = deferred<void>();
  const transfers = new ProgressTransfers(async () => original, value =>
    value.pageNo === 900 ? first.promise : Promise.reject(new Error("busy")));
  const early = transfers.save(7, position);
  const latest = transfers.save(7, { ...position, pageNo: 901 });
  const opening = transfers.read(7);
  await expect(latest).rejects.toThrow("busy");
  expect((await opening)?.pageNo).toBe(900);
  expect((await transfers.read(7))?.pageNo).toBe(900);
  first.resolve();
  await early;
});

it("retries a rejected write, then suppresses redundant ticks only after success", async () => {
  const writer = new ProgressWriter();
  const submit = vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValue(undefined);
  const report = vi.fn();
  await writer.save(position, submit, report);
  await writer.save(position, submit, report);
  await writer.save(position, submit, report);
  expect(report.mock.calls).toEqual([[true], [false]]);
  expect(submit).toHaveBeenCalledTimes(2);
});

it("a stale acknowledgment cannot hide a failed newer save", async () => {
  const writer = new ProgressWriter();
  const report = vi.fn();
  let resolve!: () => void;
  const older = writer.save(position, () => new Promise<void>(r => { resolve = r; }), report);
  const next = { ...position, pageNo: 901 };
  const submit = vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValue(undefined);
  await writer.save(next, submit, report);
  resolve();
  await older;
  expect(report.mock.calls).toEqual([[true]]);
  await writer.save(next, submit, report);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(report.mock.calls).toEqual([[true], [false]]);
});

it("a return to the original page beats a pending next-page save", async () => {
  const writer = new ProgressWriter();
  const report = vi.fn();
  const submit = vi.fn();
  await writer.save(position, submit, report);
  let reject!: (e: Error) => void;
  const slow = writer.save({ ...position, pageNo: 901 }, () => new Promise<void>((_,r) => { reject = r; }), report);
  await writer.save(position, submit, report);
  reject(new Error("late"));
  await slow;
  expect(submit).toHaveBeenCalledTimes(2);
  expect(report.mock.calls).toEqual([[false], [false]]);
});
