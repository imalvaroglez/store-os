/** Collect a complete result set through finite pages without truncating it. */
export async function readAllPages<T>(
  pageSize: number,
  fetchPage: (cursor: T | undefined, pageSize: number) => Promise<readonly T[]>,
): Promise<T[]> {
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new Error("Page size must be a positive integer.");
  }

  const result: T[] = [];
  let cursor: T | undefined;
  while (true) {
    const page = await fetchPage(cursor, pageSize);
    if (page.length > pageSize) throw new Error("A page exceeded its configured size.");
    result.push(...page);
    if (page.length < pageSize) return result;
    const nextCursor = page[page.length - 1];
    if (Object.is(nextCursor, cursor)) throw new Error("A page did not advance its cursor.");
    cursor = nextCursor;
  }
}
