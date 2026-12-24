import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import type { Database } from "../../src/db";
import { getProviderAccountUsageDetail } from "../../src/db/repositories/account-usage";
import {
  listDailyAccountUsage,
  listDailyUsage,
} from "../../src/db/repositories/daily-usage";
import { getDashboardUsage } from "../../src/db/repositories/dashboard-usage";
import { getApiKeyUsageDetail } from "../../src/db/repositories/request-usage";
import {
  listUsageGroups,
  repairQuarterHours,
} from "../../src/db/repositories/usage-rollups";
import * as schema from "../../src/db/schema";
import { readCapacity } from "../../src/domain/providers/capacity";

const NOW = Date.UTC(2026, 9, 14, 15, 30);
const DAY_MS = 86_400_000;
// Starts inside a quarter hour, so a view reads both tables.
const SINCE = NOW - DAY_MS + 60_000;

const views: Record<string, (database: Database) => Promise<unknown>> = {
  "all keys or accounts": (database) => listUsageGroups(database, SINCE),
  "one key": (database) => getApiKeyUsageDetail(database, "key", SINCE),
  "one account": (database) =>
    getProviderAccountUsageDetail(database, "account", SINCE),
  dashboard: (database) => getDashboardUsage(database, SINCE, DAY_MS),
  "daily usage": (database) =>
    listDailyUsage(database, { days: 30, now: NOW, utcOffsetMinutes: 330 }),
  "daily usage of one provider": (database) =>
    listDailyAccountUsage(database, { days: 30, now: NOW, provider: "claude" }),
  "daily usage of some keys": (database) =>
    listDailyUsage(database, { days: 30, now: NOW, apiKeyIds: ["a", "b"] }),
  "daily usage of some accounts": (database) =>
    listDailyUsage(database, { days: 30, now: NOW, accountIds: ["a", "b"] }),
};

const USAGE_TABLE = /request_usage_buckets|usage_quarter_hours/u;

// Turso bills every row a query walks, so a usage view that ignores its time
// range costs the whole usage history each time it opens.
describe("usage views read only their time range", () => {
  const client = createClient({ url: ":memory:" });
  const database = drizzle(client, { schema });
  const statements: { sql: string; args: unknown }[] = [];

  beforeAll(async () => {
    await migrate(database, { migrationsFolder: "./drizzle/migrations" });
    const batch = client.batch.bind(client);
    client.batch = (queries, mode) => {
      statements.push(...(queries as typeof statements));
      return batch(queries, mode);
    };
    const execute = client.execute.bind(client);
    client.execute = ((query: (typeof statements)[number]) => {
      statements.push(query);
      return execute(query as Parameters<typeof execute>[0]);
    }) as typeof client.execute;
  });

  afterAll(() => {
    client.close();
  });

  const usagePlans = async (
    read: (database: Database) => Promise<unknown>,
    tables = USAGE_TABLE
  ) => {
    statements.length = 0;
    await read(database);
    const plans: string[] = [];
    for (const { sql, args } of statements.splice(0)) {
      const plan = await client.execute({
        sql: `explain query plan ${sql}`,
        args: args as never,
      });
      plans.push(...plan.rows.map((row) => String(row.detail)));
    }
    return plans.filter((detail) => tables.test(detail));
  };

  const expectTimeRanges = (plans: string[]) => {
    expect(plans).not.toBeEmpty();
    expect(
      plans.filter((plan) => !/^SEARCH .*bucket_start>\?/u.test(plan))
    ).toEqual([]);
  };

  // A minute from a server that doesn't write quarter hours.
  const addMissingMinute = () =>
    database
      .insert(schema.requestUsageBuckets)
      .values({
        bucketStart: NOW,
        apiKeyId: "key",
        providerAccountId: "account",
        provider: "claude",
        endpoint: "messages",
        requestCount: 1,
        lastRequestAt: NOW,
      })
      .onConflictDoUpdate({
        target: [
          schema.requestUsageBuckets.bucketStart,
          schema.requestUsageBuckets.apiKeyId,
          schema.requestUsageBuckets.providerAccountId,
          schema.requestUsageBuckets.provider,
          schema.requestUsageBuckets.endpoint,
          schema.requestUsageBuckets.model,
        ],
        set: { rolledUpAmount: 0 },
      });

  test("capacity reads only enabled accounts and their sampled time range", async () => {
    const plans = await usagePlans(
      (db) => readCapacity(db, NOW),
      /capacity_samples|provider_accounts/u
    );
    expect(plans.filter((plan) => plan.startsWith("SCAN"))).toBeEmpty();
    expect(plans.join()).toMatch(
      /SEARCH capacity_samples .*provider_account_id=\?.*account_identity=\?.*bucket_start>\?.*bucket_start<\?/u
    );
    expect(plans).toContainEqual(
      expect.stringMatching(
        /SEARCH capacity_samples .*provider_account_id=\? AND account_identity=\? AND bucket_start<\?/u
      )
    );
  });

  test.each(Object.entries(views))("%s", async (_name, read) => {
    await addMissingMinute();
    const minutePlans = await usagePlans(read);
    expectTimeRanges(minutePlans);
    expect(minutePlans.join()).not.toContain("usage_quarter_hours");

    await repairQuarterHours(database);
    const plans = await usagePlans(read);
    expectTimeRanges(plans);
    expect(plans.join()).toContain("usage_quarter_hours");
    // One lookup of missing minutes, through the index that holds only those.
    expect(
      plans.filter((plan) => plan.includes("not_rolled_up_idx"))
    ).toHaveLength(1);
  });

  test("daily usage of accounts leaves keys alone", async () => {
    statements.length = 0;
    await listDailyAccountUsage(database, { days: 30, now: NOW });
    expect(statements.map(({ sql }) => sql).join()).not.toContain('"api_keys"');
  });

  test("quarter-hour repair", async () => {
    await addMissingMinute();
    const plans = await usagePlans(repairQuarterHours);
    expectTimeRanges(plans);
    expect(plans[0]).toContain("not_rolled_up_idx");
  });
});
