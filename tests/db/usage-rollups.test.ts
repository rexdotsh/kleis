import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import type { Database } from "../../src/db";
import {
  buildRequestUsageRow,
  recordRequestUsage,
} from "../../src/db/repositories/request-usage";
import { repairQuarterHours } from "../../src/db/repositories/usage-rollups";
import * as schema from "../../src/db/schema";
import {
  apiKeys,
  requestUsageBuckets,
  usageQuarterHours,
} from "../../src/db/schema";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const TODAY = Date.UTC(2026, 9, 14);
const NOW = TODAY + 15 * 3_600_000;

const minute = (
  bucketStart: number,
  tokens: number,
  model = "claude-opus"
) => ({
  bucketStart,
  apiKeyId: "key",
  providerAccountId: "account",
  provider: "claude" as const,
  endpoint: "messages",
  model,
  requestCount: 1,
  maxLatencyMs: tokens,
  inputTokens: tokens,
  outputTokens: 1,
  cacheReadTokens: 10,
  inputTotalTokens: tokens + 10,
  reasoningTokens: 0,
  totalTokens: tokens + 11,
  lastRequestAt: bucketStart,
});

describe("quarter-hour repair", () => {
  let client: ReturnType<typeof createClient>;
  let database: Database;

  beforeEach(async () => {
    client = createClient({ url: ":memory:" });
    database = drizzle(client, { schema });
    await migrate(database, { migrationsFolder: "./drizzle/migrations" });
    await database
      .insert(apiKeys)
      .values({ id: "key", key: "k", createdAt: 1 });
  });

  afterEach(() => {
    client.close();
  });

  const readQuarterHours = () =>
    database
      .select()
      .from(usageQuarterHours)
      .orderBy(usageQuarterHours.bucketStart, usageQuarterHours.model);

  test("replaces partly written quarter hours with the sum of their minutes", async () => {
    const start = TODAY - 3 * DAY_MS + 15 * MINUTE_MS;
    await database.insert(requestUsageBuckets).values([
      {
        ...minute(start, 5),
        inputTotalTokens: null,
        reasoningTokens: null,
        totalTokens: null,
      },
      minute(start + 14 * MINUTE_MS, 7),
      minute(start + 14 * MINUTE_MS, 1, "claude-sonnet"),
      minute(start + 15 * MINUTE_MS, 2),
      minute(NOW, 3),
    ]);
    await database
      .insert(usageQuarterHours)
      .values([minute(start, 7), minute(NOW, 3)]);

    expect(await repairQuarterHours(database)).toEqual({ days: 2 });
    expect(await readQuarterHours()).toMatchObject([
      {
        bucketStart: start,
        model: "claude-opus",
        requestCount: 2,
        maxLatencyMs: 7,
        inputTotalTokens: 32,
        reasoningTokens: 0,
        totalTokens: 34,
        lastRequestAt: start + 14 * MINUTE_MS,
      },
      { bucketStart: start, model: "claude-sonnet", requestCount: 1 },
      { bucketStart: start + 15 * MINUTE_MS, totalTokens: 13 },
      { bucketStart: NOW, requestCount: 1, totalTokens: 14 },
    ]);
    expect(await repairQuarterHours(database)).toEqual({ days: 0 });
  });

  test("deletes minutes left behind by a deleted key", async () => {
    await database
      .insert(requestUsageBuckets)
      .values([minute(NOW, 1), { ...minute(NOW, 7), apiKeyId: "deleted-key" }]);

    await repairQuarterHours(database);
    expect(await database.select().from(requestUsageBuckets)).toMatchObject([
      { apiKeyId: "key" },
    ]);
    expect(await readQuarterHours()).toMatchObject([{ apiKeyId: "key" }]);
  });

  test("continues after an interruption", async () => {
    await database
      .insert(requestUsageBuckets)
      .values([minute(TODAY - 2 * DAY_MS, 1), minute(NOW, 1)]);
    const controller = new AbortController();
    const batch = client.batch.bind(client);
    client.batch = (statements, mode) => {
      controller.abort();
      return batch(statements, mode);
    };

    await repairQuarterHours(database, controller.signal);
    expect(await readQuarterHours()).toHaveLength(1);
    await repairQuarterHours(database);
    expect(await readQuarterHours()).toHaveLength(2);
  });

  test("repairs usage that an older server adds between flushes of a newer one", async () => {
    const request = {
      apiKeyId: "key",
      providerAccountId: "account",
      provider: "claude" as const,
      endpoint: "messages" as const,
      model: "claude-opus",
      source: "upstream" as const,
      statusCode: 200,
      durationMs: 1,
      occurredAt: NOW,
    };
    // The upsert of servers that only know the minute table.
    const recordOnOlderServer = () =>
      database
        .insert(requestUsageBuckets)
        .values(buildRequestUsageRow(request))
        .onConflictDoUpdate({
          target: [
            requestUsageBuckets.bucketStart,
            requestUsageBuckets.apiKeyId,
            requestUsageBuckets.providerAccountId,
            requestUsageBuckets.provider,
            requestUsageBuckets.endpoint,
            requestUsageBuckets.model,
          ],
          set: { requestCount: sql`${requestUsageBuckets.requestCount} + 1` },
        });

    await recordRequestUsage(database, request);
    expect(await repairQuarterHours(database)).toEqual({ days: 0 });
    for (const total of [3, 6]) {
      await recordOnOlderServer();
      await recordRequestUsage(database, request);
      if (total === 6) await recordOnOlderServer();
      expect(await repairQuarterHours(database)).toEqual({ days: 1 });
      expect(await readQuarterHours()).toMatchObject([{ requestCount: total }]);
    }
  });
});
