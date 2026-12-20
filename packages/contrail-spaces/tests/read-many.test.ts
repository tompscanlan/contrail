import { describe, expect, it, vi } from "vitest";
import type { Database, Statement } from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import { readMany, READ_MANY_BATCH_LIMIT } from "../src/read-many";

const select = (db: Database, n: number) => db.prepare("SELECT ? AS n").bind(n);

describe("readMany", () => {
  it("reads together in one transaction on the SQLite adapter", async () => {
    const db = createSqliteDatabase(":memory:");
    const readBatch = vi.fn(db.readBatch!.bind(db));
    const spied = { ...db, readBatch } as Database;
    expect(await readMany(spied, [select(db, 1), select(db, 2)])).toEqual([[{ n: 1 }], [{ n: 2 }]]);
    expect(readBatch).toHaveBeenCalledTimes(1);
  });

  it("reads one after another when the statements are not the adapter's own, whatever the error text", async () => {
    const db = createSqliteDatabase(":memory:");
    const readBatch = vi.fn(async () => {
      throw new Error("a different adapter's words, not 'prepared by this database'");
    });
    // A wrapper's statements: they answer, but the adapter cannot take them.
    const wrapped = (n: number) => {
      const inner = select(db, n);
      return { bind: () => wrapped(n), all: () => inner.all(), first: () => inner.first(), run: () => inner.run() } as unknown as Statement;
    };
    const wrapper = { ...db, readBatch } as Database;
    expect(await readMany(wrapper, [wrapped(1), wrapped(2)])).toEqual([[{ n: 1 }], [{ n: 2 }]]);
    expect(readBatch).not.toHaveBeenCalled();
  });

  it("does not hide an error of the read itself", async () => {
    const db = createSqliteDatabase(":memory:");
    const failing = vi.fn(async () => {
      throw new Error("boom");
    });
    await expect(readMany({ ...db, readBatch: failing } as Database, [select(db, 1)])).rejects.toThrow("boom");
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it("splits a long read for D1 into batches of at most the limit, in order", async () => {
    const sqlite = createSqliteDatabase(":memory:");
    const sizes: number[] = [];
    // D1-shaped: no dialect, and `batch` answers.
    const d1 = {
      prepare: (sql: string) => sqlite.prepare(sql),
      batch: async (statements: Statement[]) => {
        sizes.push(statements.length);
        return Promise.all(statements.map((statement) => statement.all()));
      },
    } as unknown as Database;
    const total = READ_MANY_BATCH_LIMIT * 2 + 7;
    const rows = await readMany(d1, Array.from({ length: total }, (_, n) => select(d1, n)));
    expect(sizes).toEqual([READ_MANY_BATCH_LIMIT, READ_MANY_BATCH_LIMIT, 7]);
    expect(rows.map(([row]) => row.n)).toEqual(Array.from({ length: total }, (_, n) => n));
  });
});
