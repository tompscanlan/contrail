// What an anonymous `authorizeSpace` and the first read of a small public
// Space ask the database, counted as Cloudflare bills them (a batch is one
// query; Workers Free allows 50 per invocation). The real runtime and storage
// run; only the authority's host is simulated. Once on SQLite and once on the
// local workerd D1 binding (Miniflare). NO_WORKERD=1 leaves D1 out.
// Set COST_REPORT=1 to print the per-statement breakdown.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { bindRecordValidationLexicons, resolveConfig } from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import type { Database } from "@atmo-dev/contrail";
import { createSpacesWorker } from "../src/worker";
import { describeCost, metered, type Cost } from "./fixtures/metered-db";
import { publicHost } from "./fixtures/public-host";

const group = "did:plc:gggggggggggggggggggggggg";
const type = "org.example.meta";
const collection = "org.example.about";
const GROUP_HOST = "https://groups.example";
const space = `at:space/${group}/${type}/self`;
const key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const MINUTE = 60_000;

const lexicons = [
  {
    lexicon: 1,
    id: collection,
    defs: {
      main: {
        type: "record",
        key: "any",
        record: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
      },
    },
  },
];
const publicPolicy = { $type: "org.atgrp.policy", publicRead: true, grants: [{ role: "member", read: true }] };

let miniflare: { getD1Database(name: string): Promise<unknown>; dispose(): Promise<void> } | undefined;
let d1Count = 0;
const D1_SLOTS = 8;
async function d1(): Promise<Database> {
  if (!miniflare) {
    const require = createRequire(import.meta.url);
    const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve("wrangler"))("miniflare");
    miniflare = new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        modules: true,
        script: "export default {fetch(){return new Response()}}",
        compatibilityDate: "2026-04-01",
        d1Databases: Array.from({ length: D1_SLOTS }, (_, index) => `DB${index}`),
        outboundService: () => {
          throw Error("network");
        },
      }),
    );
  }
  if (d1Count >= D1_SLOTS) throw new Error("add D1 slots");
  return (await miniflare!.getD1Database(`DB${d1Count++}`)) as unknown as Database;
}
afterAll(async () => {
  await miniflare?.dispose();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

const report = (label: string, cost: Cost) => {
  if (process.env.COST_REPORT) console.log(describeCost(label, cost));
};
const summary = (cost: Cost) => ({ queries: cost.queries, statements: cost.statements });

/** One group's public meta Space, opened the way an application does it
 * without a person: ask, authorize, read. `isolate` makes a new worker (and so
 * a new schema check and DID cache) on the same database, as a new invocation
 * on a cold isolate has. */
async function world(raw: Database) {
  const projection = resolveConfig({
    namespace: "org.example.private",
    profiles: [],
    collections: { about: { collection, validate: true } },
    validation: { verifyCid: false },
  });
  bindRecordValidationLexicons(projection, lexicons);
  const authority = await publicHost({
    group,
    space,
    origin: GROUP_HOST,
    collection,
    policy: publicPolicy,
    records: {
      self: { $type: collection, name: "Riders" },
      one: { $type: collection, name: "One" },
      two: { $type: collection, name: "Two" },
    },
  });
  const meter = metered(raw);
  const isolate = () => {
    const worker = createSpacesWorker({
      projection,
      lexicons,
      spaceTypes: {
        [type]: {
          collections: [collection],
          authority: ({ host: origin, published }: { host: string; published?: { $type?: string } }) =>
            origin === GROUP_HOST && published?.$type === "org.atgrp.policy",
        },
      },
      protocol: { fetch: authority.fetch },
    } as never);
    return worker.integrated(
      { DB: meter.db, SPACES_CREDENTIAL_ENCRYPTION_KEY: key },
      { waitUntil() {} } as unknown as ExecutionContext,
    );
  };
  const read = (runtime: ReturnType<typeof isolate>) =>
    runtime.readSpace({ space }, async (reader) => (await reader.listRecords({ collection, limit: 20 })).records.length);
  return { meter, isolate, read, authority };
}

describe.each(process.env.NO_WORKERD ? ["SQLite"] : ["SQLite", "workerd D1"])("anonymous open on %s", (store) => {
  const open = async () => world(store === "SQLite" ? createSqliteDatabase(":memory:") : await d1());

  it("counts a cold open, a renewal and a warm read", async () => {
    const w = await open();
    const runtime = w.isolate();

    const init = await w.meter.measure(() => runtime.ready!());
    report("schema check (a new isolate, existing schema or not)", init);
    const cold = await w.meter.measure(async () => {
      const authorized = await runtime.authorizeSpace({ space, wait: true });
      return { authorized, count: await w.read(runtime) };
    });
    report("cold: authorize + first read", cold);
    expect(cold.result.count).toBe(3);

    // The same isolate and nothing changed: only the read.
    const warm = await w.meter.measure(() => w.read(runtime));
    report("warm read", warm);
    expect(warm.result).toBe(3);

    // The grant ran out (credentials last ten minutes): authorize again.
    vi.setSystemTime(Date.now() + 11 * MINUTE);
    w.authority.requests.length = 0;
    const renewal = await w.meter.measure(async () => {
      const authorized = await runtime.authorizeSpace({ space, wait: true });
      return { authorized, count: await w.read(runtime) };
    });
    report("renewal: authorize + read", renewal);
    expect(renewal.result.count).toBe(3);
    const renewalRequests = [...w.authority.requests];

    // A new isolate on a database that already holds the Space.
    vi.setSystemTime(Date.now() + 11 * MINUTE);
    const next = w.isolate();
    w.authority.requests.length = 0;
    const isolated = await w.meter.measure(async () => {
      await next.authorizeSpace({ space, wait: true });
      return w.read(next);
    });
    report("renewal on a new isolate", isolated);

    // The ceiling a regression must not pass. Lower these when a cut lands.
    expect({
      init: summary(init),
      cold: summary(cold),
      warm: summary(warm),
      renewal: summary(renewal),
      isolate: summary(isolated),
      renewalRequests: renewalRequests.length,
    }).toEqual({
      init: { queries: 4, statements: 26 },
      cold: { queries: 25, statements: 48 },
      warm: { queries: 3, statements: 5 },
      renewal: { queries: 9, statements: 23 },
      isolate: { queries: 10, statements: 24 },
      renewalRequests: 3,
    });
  }, 120_000);
});
