import type { Database, Statement } from "@atmo-dev/contrail";

/** Most statements one D1 `batch` is given. A batch is one billed query, but
 * a very long one is better as several, and the reads here are independent
 * anyway (no snapshot is promised across them). */
export const READ_MANY_BATCH_LIMIT = 50;

/** Whether `readBatch` can take these statements: only a database's own
 * statements run in its read transaction, and a statement made by a wrapper
 * around the adapter is not one. Asked up front, never read off an error. */
function readableTogether(db: Database, statements: readonly Statement[]) {
  return (
    typeof db.readBatch === "function" &&
    statements.every((statement) => typeof (statement as { _allSync?: unknown })?._allSync === "function")
  );
}

/** Independent reads as one query where the database can answer them from one
 * read transaction: D1's `batch` (in groups of at most `READ_MANY_BATCH_LIMIT`
 * statements), or an adapter's `readBatch` when it can take these statements.
 * Anywhere else they run one after another, as separate calls always did. The
 * statements must read only; none may depend on another's answer. Any error
 * from the database is the caller's: nothing is retried another way. */
export async function readMany(
  db: Database,
  statements: readonly Statement[],
): Promise<Record<string, unknown>[][]> {
  let results: { results?: unknown }[] | undefined;
  if (db.dialect === undefined) {
    results = [];
    for (let offset = 0; offset < statements.length; offset += READ_MANY_BATCH_LIMIT)
      results.push(...(await db.batch(statements.slice(offset, offset + READ_MANY_BATCH_LIMIT))));
  } else if (readableTogether(db, statements)) {
    results = await db.readBatch!([...statements]);
  }
  if (
    results &&
    results.length === statements.length &&
    results.every((result) => Array.isArray(result?.results))
  )
    return results.map((result) => result.results as Record<string, unknown>[]);
  const rows: Record<string, unknown>[][] = [];
  for (const statement of statements)
    rows.push(((await statement.all<Record<string, unknown>>()).results ?? []) as Record<string, unknown>[]);
  return rows;
}
