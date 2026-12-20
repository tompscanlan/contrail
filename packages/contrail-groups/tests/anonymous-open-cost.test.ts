// What opening a group's public meta Space without a person costs the
// database, over the real Spaces runtime (only the group's host is a stand-in)
// and counted as Cloudflare bills it: a batch is one query, and Workers Free
// allows 50 per invocation. The Spaces package pins the same path alone
// (`anonymous-cost.test.ts` there); this adds what the groups index does
// around it. Set COST_REPORT=1 for the per-statement breakdown.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import { createGroupsIndex } from "../src/index.js";
import { groupsStore } from "../src/store.js";
import { GROUP, HOST, META, MINUTE } from "./support/runtime.js";

// The sibling package's sources and fixtures, by path (see support/runtime.ts).
const sibling = (file: string) =>
  import(/* @vite-ignore */ new URL(`../../contrail-spaces/${file}`, import.meta.url).href);
const { createSpacesWorker } = await sibling("src/worker.ts");
const { metered, describeCost } = await sibling("tests/fixtures/metered-db.ts");
const { publicHost } = await sibling("tests/fixtures/public-host.ts");

const ABOUT = "org.atgrp.about";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

const summary = (cost: { queries: number; statements: number }) => ({
  queries: cost.queries,
  statements: cost.statements,
});

describe("an anonymous open of a group's meta Space", () => {
  it("counts a cold open, a renewal and a warm one", async () => {
    const host = await publicHost({
      group: GROUP,
      space: META,
      origin: HOST,
      collection: ABOUT,
      policy: { $type: "org.atgrp.policy", publicRead: true, grants: [] },
      records: { self: { $type: ABOUT, displayName: "Riders", description: "Weekend rides" } },
    });
    const meter = metered(createSqliteDatabase(":memory:"));
    const index = createGroupsIndex({ hosts: [HOST] });
    const worker = createSpacesWorker(
      index.extend({
        projection: { namespace: "com.example.private", profiles: [], collections: {} },
        lexicons: [],
        protocol: { fetch: host.fetch },
        spaceTypes: {},
      } as never),
    );
    const env = { DB: meter.db, SPACES_CREDENTIAL_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" };
    const ctx = { waitUntil() {} } as unknown as ExecutionContext;
    index.attach({ integrated: (e: never, c: never) => worker.integrated(e, c) } as never);
    const groups = index.integrated(env as never, ctx);
    const report = (label: string, cost: Parameters<typeof describeCost>[1]) => {
      if (process.env.COST_REPORT) console.log(describeCost(label, cost));
    };
    // What a page does with a group: let anyone in (asking for the policy
    // too), then read what the page shows.
    const open = () => groups.open({ space: META, policy: true });
    const read = () => groups.info({ group: GROUP });

    // A new isolate on a database that has the schemas and already knows
    // the group's host (a directory lists only groups it has pinned).
    await meter.measure(() => (worker.integrated(env, ctx) as { ready(): Promise<void> }).ready());
    await groupsStore(meter.db as never).pin(GROUP, HOST, true);
    const cold = await meter.measure(open);
    report("cold open", cold);
    expect(cold.result).toMatchObject({ read: true, via: "public" });
    const first = await meter.measure(read);
    report("first read after it", first);
    expect(first.result).toMatchObject({ name: "Riders" });

    const warm = await meter.measure(open);
    report("warm open", warm);
    expect(warm.result.read).toBe(true);

    vi.setSystemTime(Date.now() + 11 * MINUTE);
    host.requests.length = 0;
    const renewal = await meter.measure(open);
    report("renewal", renewal);
    expect(renewal.result.read).toBe(true);

    // Lower these when a cut lands; a raise needs a reason here. A page that
    // refreshes a cold group adds its own reads to `cold` and `read`.
    expect({
      cold: summary(cold),
      read: summary(first),
      warm: summary(warm),
      renewal: summary(renewal),
      requests: host.requests.length,
    }).toEqual({
      cold: { queries: 33, statements: 59 },
      read: { queries: 7, statements: 9 },
      warm: { queries: 5, statements: 7 },
      renewal: { queries: 18, statements: 33 },
      requests: 3,
    });
  });
});
