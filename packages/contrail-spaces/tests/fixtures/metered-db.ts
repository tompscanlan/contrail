// A database that counts what the application executes, on any adapter
// (SQLite, or the local workerd D1 binding through Miniflare). The unit is the
// one Cloudflare bills against the 50-per-invocation limit: a `first`, `all`
// or `run` is one query, a whole `batch` is one query however many statements
// it holds, and so is a `readBatch` (D1's own `batch` is that transaction).
import type { Database } from "@atmo-dev/contrail";

export interface Cost {
  /** Billed queries: single statements plus one per batch. */
  queries: number;
  batches: number;
  /** Every statement, in a batch or not. */
  statements: number;
  /** Per statement text: how many times it ran, and how many of those ran inside a batch. */
  breakdown: Map<string, { runs: number; batched: number }>;
  /** Every query in the order it ran; a batch is one entry listing its statements. */
  order: string[];
}

const shorten = (sql: string) => sql.replace(/\s+/g, " ").trim().slice(0, 150);

export function metered(raw: Database) {
  let cost: Cost | null = null;
  const inner = new WeakMap<object, unknown>();
  const texts = new WeakMap<object, string>();
  const note = (sql: string, batched: boolean) => {
    if (!cost) return;
    cost.statements++;
    const key = shorten(sql);
    const entry = cost.breakdown.get(key) ?? { runs: 0, batched: 0 };
    entry.runs++;
    if (batched) entry.batched++;
    cost.breakdown.set(key, entry);
  };
  const wrap = (statement: any, sql: string): any => {
    const wrapped: any = { bind: (...values: unknown[]) => wrap(statement.bind(...values), sql) };
    for (const method of ["first", "all", "run"]) {
      wrapped[method] = (...args: unknown[]) => {
        if (cost) (cost.queries++, cost.order.push(shorten(sql).slice(0, 110)));
        note(sql, false);
        return statement[method](...args);
      };
    }
    // A wrapper that hands statements on to `readBatch` keeps what the adapter
    // asks of them (they are unwrapped again in `group`).
    if (typeof statement._allSync === "function") wrapped._allSync = () => statement._allSync();
    inner.set(wrapped, statement);
    texts.set(wrapped, sql);
    return wrapped;
  };
  const group = (statements: object[]) => {
    if (cost) {
      cost.queries++;
      cost.batches++;
      cost.order.push(`BATCH [${statements.map((statement) => shorten(texts.get(statement) ?? "?").slice(0, 60)).join(" | ")}]`);
    }
    for (const statement of statements) note(texts.get(statement) ?? "?", true);
    return statements.map((statement) => inner.get(statement)) as never;
  };
  const db = {
    ...raw,
    prepare: (sql: string) => wrap(raw.prepare(sql), sql),
    batch: (statements: object[]) => raw.batch(group(statements)),
    ...(raw.readBatch && {
      readBatch: (statements: object[]) => raw.readBatch!(group(statements)),
    }),
  } as Database;
  return {
    db,
    async measure<T>(work: () => Promise<T>): Promise<Cost & { result: T }> {
      cost = { queries: 0, batches: 0, statements: 0, breakdown: new Map(), order: [] };
      try {
        const result = await work();
        return { ...cost, result };
      } finally {
        cost = null;
      }
    },
  };
}

/** The breakdown as lines: runs (batched), then the statement. */
export function describeCost(label: string, cost: Cost): string {
  const lines = [...cost.breakdown].sort((a, b) => b[1].runs - a[1].runs)
    .map(([sql, { runs, batched }]) => `  ${String(runs).padStart(3)}x${batched ? ` (${batched} batched)` : ""} ${sql}`);
  const order = process.env.COST_REPORT === "order" ? ["  in order:", ...cost.order.map((entry, index) => `  ${String(index + 1).padStart(3)} ${entry}`)] : [];
  return [`${label}: ${cost.queries} queries (${cost.batches} batches), ${cost.statements} statements`, ...lines, ...order].join("\n");
}
