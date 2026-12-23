import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import type { Database } from "../../src/db";
import { listProviderAccountDailyTokens } from "../../src/db/repositories/account-daily-tokens";
import { getProviderAccountUsageDetail } from "../../src/db/repositories/account-usage";
import { getDashboardUsage } from "../../src/db/repositories/dashboard-usage";
import { getApiKeyUsageDetail } from "../../src/db/repositories/request-usage";
import { listUsageGroups } from "../../src/db/repositories/usage-shared";
import { repairQuarterHours } from "../../src/db/repositories/usage-rollups";
import * as schema from "../../src/db/schema";

const NOW = Date.UTC(2026, 9, 14, 15, 30);
const DAY_MS = 86_400_000;
const SINCE = NOW - DAY_MS;

const views: Record<string, (database: Database) => Promise<unknown>> = {
  "all keys or accounts": (database) => listUsageGroups(database, SINCE),
  "one key": (database) => getApiKeyUsageDetail(database, "key", SINCE),
  "one account": (database) =>
    getProviderAccountUsageDetail(database, "account", SINCE),
  dashboard: (database) => getDashboardUsage(database, SINCE, DAY_MS),
  "daily tokens": (database) =>
    listProviderAccountDailyTokens(database, { days: 30, now: NOW }),
  "daily tokens of one provider": (database) =>
    listProviderAccountDailyTokens(database, {
      days: 30,
      now: NOW,
      provider: "claude",
    }),
  "daily tokens of some accounts": (database) =>
    listProviderAccountDailyTokens(database, {
      days: 30,
      now: NOW,
      accountIds: ["account", "other"],
    }),
  "quarter-hour repair": async (database) => {
    await database.insert(schema.requestUsageBuckets).values({
      bucketStart: NOW,
      apiKeyId: "key",
      providerAccountId: "account",
      provider: "claude",
      endpoint: "messages",
      requestCount: 1,
      lastRequestAt: NOW,
    });
    await repairQuarterHours(database);
  },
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

  test.each(Object.entries(views))("%s", async (_name, read) => {
    statements.length = 0;
    await read(database);
    const usageQueries = statements.filter(
      ({ sql }) => USAGE_TABLE.test(sql) && !sql.includes("values")
    );
    expect(usageQueries).not.toBeEmpty();

    for (const { sql, args } of usageQueries) {
      const plan = await client.execute({
        sql: `explain query plan ${sql}`,
        args: args as never,
      });
      const reads = plan.rows
        .map((row) => String(row.detail))
        .filter((detail) => USAGE_TABLE.test(detail));
      expect(reads).toEqual([
        expect.stringMatching(/^SEARCH .*bucket_start>\?/u),
      ]);
    }
  });
});
