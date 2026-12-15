import { describe, expect, it } from "vitest";
import { readAllPages } from "./paginatedRead";

describe("readAllPages", () => {
  it("reads every item through pages no larger than the configured batch", async () => {
    const source = Array.from({ length: 21 }, (_, index) => index);
    const calls: Array<{ cursor: number | undefined; pageSize: number }> = [];

    const result = await readAllPages<number>(10, async (cursor, pageSize) => {
      calls.push({ cursor, pageSize });
      const start = cursor === undefined ? 0 : cursor + 1;
      return source.slice(start, start + pageSize);
    });

    expect(result).toEqual(source);
    expect(calls).toEqual([
      { cursor: undefined, pageSize: 10 },
      { cursor: 9, pageSize: 10 },
      { cursor: 19, pageSize: 10 },
    ]);
  });

  it("rejects a non-positive page size", async () => {
    await expect(readAllPages<number>(0, async () => [])).rejects.toThrow(/positive integer/i);
  });
});
