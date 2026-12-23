import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import type { Database } from "../../src/db";
import { recomputeQuarterHours } from "../../src/db/repositories/usage-rollups";
import * as schema from "../../src/db/schema";
import {
  requestUsageBuckets,
  usageQuarterHours,
  usageRollupState,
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

describe("quarter-hour recompute", () => {
  let client: ReturnType<typeof createClient>;
  let database: Database;

  beforeEach(async () => {
    client = createClient({ url: ":memory:" });
    database = drizzle(client, { schema });
    await migrate(database, { migrationsFolder: "./drizzle/migrations" });
  });

  afterEach(() => {
    client.close();
  });

  const readQuarterHours = () =>
    database
      .select()
      .from(usageQuarterHours)
      .orderBy(usageQuarterHours.bucketStart, usageQuarterHours.model);

  const readState = async () =>
    (await database.select().from(usageRollupState))[0];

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

    const expected = [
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
    ];
    for (const days of [4, 2]) {
      expect(await recomputeQuarterHours(database, NOW)).toEqual({
        days,
        completed: true,
      });
      expect(await readQuarterHours()).toMatchObject(expected);
    }
    expect(await readState()).toMatchObject({ completedAt: NOW });
  });

  test("continues after an interruption and is only complete at the end", async () => {
    await database
      .insert(requestUsageBuckets)
      .values([minute(TODAY - 2 * DAY_MS, 1), minute(NOW, 1)]);
    const controller = new AbortController();
    const batch = client.batch.bind(client);
    client.batch = (statements, mode) => {
      controller.abort();
      return batch(statements, mode);
    };

    await recomputeQuarterHours(database, NOW, controller.signal);
    expect(await readQuarterHours()).toHaveLength(1);
    expect(await readState()).toMatchObject({ completedAt: null });

    await recomputeQuarterHours(database, NOW);
    expect(await readQuarterHours()).toHaveLength(2);
    expect(await readState()).toMatchObject({ completedAt: NOW });
  });

  test("picks up minutes a rolled-back server wrote after the last run", async () => {
    await recomputeQuarterHours(database, NOW);
    await database
      .insert(requestUsageBuckets)
      .values([minute(NOW - DAY_MS, 1), minute(NOW + 2 * DAY_MS, 1)]);

    await recomputeQuarterHours(database, NOW + 3 * DAY_MS);
    expect(await readQuarterHours()).toHaveLength(2);
  });
});
