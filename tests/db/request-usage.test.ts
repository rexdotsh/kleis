import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import type { Database } from "../../src/db";
import { createApiKey } from "../../src/db/repositories/api-keys";
import { getDashboardUsage } from "../../src/db/repositories/dashboard-usage";
import {
  getApiKeyUsageDetail,
  recordRequestUsage,
  recordTokenUsage,
  summarizeApiKeyUsage,
} from "../../src/db/repositories/request-usage";
import { listUsageGroups } from "../../src/db/repositories/usage-rollups";
import { requestUsageBuckets } from "../../src/db/schema";
import * as schema from "../../src/db/schema";

describe("request usage token accounting", () => {
  let client: ReturnType<typeof createClient> | undefined;
  let database: Database;

  beforeEach(async () => {
    client = createClient({ url: ":memory:" });
    database = drizzle(client, { schema });
    await migrate(database, { migrationsFolder: "./drizzle/migrations" });
  });

  afterEach(() => {
    client?.close();
  });

  test("stores rich usage and derives totals for historical rows", async () => {
    const now = Date.now();
    const { id: richKey } = await createApiKey(database, {}, now);
    const { id: legacyKey } = await createApiKey(database, {}, now);
    await recordRequestUsage(database, {
      apiKeyId: richKey,
      providerAccountId: "codex-account",
      provider: "codex",
      endpoint: "responses",
      model: "gpt-5.6-sol",
      source: "upstream",
      statusCode: 200,
      durationMs: 25,
      occurredAt: now,
      tokenUsage: {
        inputTokens: 70,
        outputTokens: 20,
        cacheReadTokens: 20,
        cacheWriteTokens: 10,
        reasoningTokens: 8,
        totalTokens: 120,
      },
    });
    await database.insert(requestUsageBuckets).values({
      bucketStart: now - (now % 60_000),
      apiKeyId: legacyKey,
      providerAccountId: "codex-account",
      provider: "codex",
      endpoint: "responses",
      model: "gpt-5-codex",
      requestCount: 1,
      successCount: 1,
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 2,
      cacheWriteTokens: 3,
      lastRequestAt: now,
    });
    await recordTokenUsage(database, {
      apiKeyId: legacyKey,
      providerAccountId: "codex-account",
      provider: "codex",
      endpoint: "responses",
      model: "gpt-5-codex",
      occurredAt: now,
      tokenUsage: {
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    });

    const summaries = summarizeApiKeyUsage(
      await listUsageGroups(database, now - 60_000)
    );
    const rich = summaries.find((summary) => summary.apiKeyId === richKey);
    const legacy = summaries.find((summary) => summary.apiKeyId === legacyKey);

    expect(rich).toMatchObject({
      inputTokens: 70,
      inputTotalTokens: 100,
      outputTokens: 20,
      reasoningTokens: 8,
      totalTokens: 120,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
    });
    expect(legacy).toMatchObject({
      inputTokens: 11,
      inputTotalTokens: 16,
      outputTokens: 6,
      reasoningTokens: 0,
      totalTokens: 22,
    });
  });

  test("groups minute rows before applying the dashboard chart limit", async () => {
    const anchor = Date.parse("2026-09-25T12:00:00Z");
    await database.insert(requestUsageBuckets).values(
      Array.from({ length: 240 }, (_, index) => ({
        bucketStart: anchor - index * 60_000,
        apiKeyId: "chart-key",
        providerAccountId: "codex-account",
        provider: "codex" as const,
        endpoint: "responses",
        model: "gpt-6-sol",
        requestCount: 1,
        successCount: 1,
        inputTokens: 2,
        cacheReadTokens: 3,
        lastRequestAt: anchor - index * 60_000,
      }))
    );

    const dashboard = await getDashboardUsage(
      database,
      anchor - 86_400_000,
      86_400_000
    );

    expect(dashboard.bucketSizeMs).toBe(900_000);
    expect(dashboard.buckets).toHaveLength(17);
    expect(
      dashboard.buckets.every(
        (bucket) => bucket.bucketStart % dashboard.bucketSizeMs === 0
      )
    ).toBe(true);
    expect(dashboard.totals.requestCount).toBe(240);
    expect(
      dashboard.buckets.reduce((sum, bucket) => sum + bucket.requestCount, 0)
    ).toBe(240);
    expect(
      dashboard.buckets.reduce((sum, bucket) => sum + bucket.cacheReadTokens, 0)
    ).toBe(720);
  });

  test("returns previous-window request buckets for the comparison line", async () => {
    const anchor = Date.parse("2026-09-25T12:00:00Z");
    const windowMs = 86_400_000;
    await database.insert(requestUsageBuckets).values(
      [anchor - 3_600_000, anchor - windowMs - 3_600_000].map(
        (bucketStart, index) => ({
          bucketStart,
          apiKeyId: "chart-key",
          providerAccountId: "codex-account",
          provider: "codex" as const,
          endpoint: "responses",
          model: "gpt-6-sol",
          requestCount: index + 2,
          successCount: index + 2,
          lastRequestAt: bucketStart,
        })
      )
    );

    const dashboard = await getDashboardUsage(
      database,
      anchor - windowMs,
      windowMs
    );

    expect(dashboard.buckets.map((bucket) => bucket.requestCount)).toEqual([2]);
    expect(dashboard.previousBuckets).toEqual([
      { bucketStart: anchor - windowMs - 3_600_000, requestCount: 3 },
    ]);
    expect(dashboard.previousTotals.requestCount).toBe(3);
  });

  test("limits the dashboard to the most recent of equally used models", async () => {
    const anchor = Date.parse("2026-09-25T12:00:00Z");
    await database.insert(requestUsageBuckets).values(
      Array.from({ length: 121 }, (_, minutesAgo) => ({
        bucketStart: anchor - minutesAgo * 60_000,
        apiKeyId: "key",
        providerAccountId: "codex-account",
        provider: "codex" as const,
        endpoint: "responses",
        model: `model-${minutesAgo}`,
        requestCount: 1,
        successCount: 1,
        outputTokens: minutesAgo,
        lastRequestAt: anchor - minutesAgo * 60_000,
      }))
    );

    const { byModel } = await getDashboardUsage(
      database,
      anchor - 86_400_000,
      86_400_000
    );

    expect(byModel).toHaveLength(120);
    expect(byModel[0]?.model).toBe("model-119");
    expect(byModel.at(-1)?.model).toBe("model-0");
  });

  test("lists a quiet key's failures however many busier keys there are", async () => {
    const now = Date.now();
    const record = async (
      statusCode: number,
      requests: number,
      providerAccountId: string
    ) => {
      const { id } = await createApiKey(database, {}, now);
      for (let index = 0; index < requests; index++) {
        await recordRequestUsage(database, {
          apiKeyId: id,
          providerAccountId,
          provider: "claude",
          endpoint: "messages",
          model: "claude-opus-4-7",
          source: "upstream",
          statusCode,
          durationMs: 1,
          occurredAt: now,
        });
      }
      return id;
    };
    for (let index = 0; index < 120; index++) await record(200, 2, "healthy");
    const quiet = await record(429, 1, "full");

    const { byKey, failures } = await getDashboardUsage(
      database,
      now - 3_600_000,
      3_600_000
    );
    expect(byKey.map((row) => row.apiKeyId)).not.toContain(quiet);
    expect(failures).toMatchObject([
      { apiKeyId: quiet, providerAccountId: "full", rateLimitCount: 1 },
    ]);

    for (let index = 0; index < 120; index++) await record(500, 2, "failing");
    const crowded = await getDashboardUsage(
      database,
      now - 3_600_000,
      3_600_000
    );
    expect(crowded.failures.map((row) => row.apiKeyId)).not.toContain(quiet);
    expect(crowded).toMatchObject({
      failureCount: 121,
      rateLimitedKeyCount: 1,
    });
  });

  test("breaks a key's usage down by the account that served it", async () => {
    const now = Date.now();
    const key = await createApiKey(database, { label: "laptop" }, now);
    const request = (providerAccountId: string, statusCode: number) =>
      recordRequestUsage(database, {
        apiKeyId: key.id,
        providerAccountId,
        provider: providerAccountId.startsWith("codex") ? "codex" : "claude",
        endpoint: providerAccountId.startsWith("codex")
          ? "responses"
          : "messages",
        model: "model",
        source: "upstream",
        statusCode,
        durationMs: 10,
        occurredAt: now,
      });
    await request("codex-a", 200);
    await request("codex-a", 200);
    await request("claude-b", 200);
    await request("claude-b", 429);
    await request("claude-b", 200);

    const detail = await getApiKeyUsageDetail(database, key.id, now - 60_000);

    expect(
      detail?.accounts.map((account) => ({
        id: account.providerAccountId,
        provider: account.provider,
        requests: account.requestCount,
        successes: account.successCount,
      }))
    ).toEqual([
      { id: "claude-b", provider: "claude", requests: 3, successes: 2 },
      { id: "codex-a", provider: "codex", requests: 2, successes: 2 },
    ]);
  });
});
