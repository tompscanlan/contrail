import type { Database, Statement } from "@atmo-dev/contrail";

/** Independent reads as one query where the database can answer them from one
 * read transaction: D1's `batch`, or an adapter's `readBatch`. Anywhere else
 * they run one after another, as separate calls always did. The statements
 * must read only; none may depend on another's answer. */
export async function readMany(
  db: Database,
  statements: readonly Statement[],
): Promise<Record<string, unknown>[][]> {
  let results: { results?: unknown }[] | undefined;
  if (db.dialect === undefined) results = await db.batch([...statements]);
  else if (typeof db.readBatch === "function") {
    try {
      results = await db.readBatch([...statements]);
    } catch (error) {
      // A wrapper around the adapter that hands back statements of its own
      // cannot use it. Nothing ran: read one after another instead.
      if (!(error instanceof Error && /prepared by this database/.test(error.message))) throw error;
    }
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
