import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import type { Database } from "../../src/db";
import { listDailyUsage } from "../../src/db/repositories/daily-usage";
import {
  apiKeys,
  providerAccounts,
  requestUsageBuckets,
} from "../../src/db/schema";
import * as schema from "../../src/db/schema";

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 9, 14, 15, 30);
const TODAY = Date.UTC(2026, 9, 14);

type BucketInput = {
  bucketStart: number;
  providerAccountId?: string;
  provider?: "claude" | "codex";
  apiKeyId?: string;
  model?: string;
  requestCount?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  inputTotalTokens?: number | null;
  totalTokens?: number | null;
};

describe("daily usage", () => {
  let client: ReturnType<typeof createClient> | undefined;
  let database: Database;

  const insertBucket = (input: BucketInput) =>
    database.insert(requestUsageBuckets).values({
      bucketStart: input.bucketStart,
      apiKeyId: input.apiKeyId ?? "key",
      providerAccountId: input.providerAccountId ?? "claude-a",
      provider: input.provider ?? "claude",
      endpoint: "messages",
      model: input.model ?? "claude-opus",
      requestCount: input.requestCount ?? 1,
      successCount: input.requestCount ?? 1,
      inputTokens: input.inputTokens ?? 0,
      outputTokens: input.outputTokens ?? 0,
      cacheReadTokens: input.cacheReadTokens ?? 0,
      cacheWriteTokens: input.cacheWriteTokens ?? 0,
      inputTotalTokens: input.inputTotalTokens ?? null,
      totalTokens: input.totalTokens ?? null,
      lastRequestAt: input.bucketStart,
    });

  beforeEach(async () => {
    client = createClient({ url: ":memory:" });
    database = drizzle(client, { schema });
    await migrate(database, { migrationsFolder: "./drizzle/migrations" });
    const account = (id: string, provider: "claude" | "codex", at: number) => ({
      id,
      provider,
      accessToken: `access-${id}`,
      refreshToken: `refresh-${id}`,
      expiresAt: NOW + DAY_MS,
      createdAt: at,
      updatedAt: at,
    });
    await database
      .insert(providerAccounts)
      .values([
        account("claude-a", "claude", 1),
        account("claude-b", "claude", 2),
        account("codex-a", "codex", 3),
      ]);
  });

  afterEach(() => {
    client?.close();
  });

  test("groups by UTC day and fills days without traffic", async () => {
    await insertBucket({
      bucketStart: TODAY - 60_000,
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
    await insertBucket({
      bucketStart: TODAY,
      inputTokens: 20,
      outputTokens: 2,
      cacheReadTokens: 100,
      totalTokens: 122,
    });
    await insertBucket({
      bucketStart: TODAY + 15 * 60_000,
      apiKeyId: "other-key",
      model: "claude-sonnet",
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
    });

    const {
      accounts: [account],
    } = await listDailyUsage(database, {
      days: 30,
      now: NOW,
      accountIds: ["claude-a"],
    });

    expect(account?.daily).toHaveLength(30);
    expect(account?.daily[0]?.date).toBe("2026-09-15");
    expect(account?.daily[0]?.dayStart).toBe(TODAY - 29 * DAY_MS);
    expect(account?.daily.at(-1)).toMatchObject({
      date: "2026-10-14",
      dayStart: TODAY,
      requestCount: 2,
      inputTokens: 21,
      outputTokens: 3,
      cacheReadTokens: 100,
      totalTokens: 124,
    });
    expect(account?.daily.at(-2)).toMatchObject({
      date: "2026-10-13",
      requestCount: 1,
      totalTokens: 15,
    });
    expect(account?.daily.at(-3)).toMatchObject({
      date: "2026-10-12",
      requestCount: 0,
      totalTokens: 0,
    });
    expect(account?.totals).toMatchObject({
      requestCount: 3,
      totalTokens: 139,
      cacheReadTokens: 100,
    });
  });

  test("keeps only the requested window", async () => {
    const firstDay = TODAY - 29 * DAY_MS;
    await insertBucket({ bucketStart: firstDay - 60_000, totalTokens: 1000 });
    await insertBucket({ bucketStart: firstDay, totalTokens: 7 });
    await insertBucket({ bucketStart: TODAY + DAY_MS, totalTokens: 5000 });

    const {
      accounts: [thirty],
    } = await listDailyUsage(database, {
      days: 30,
      now: NOW,
      accountIds: ["claude-a"],
    });
    expect(thirty?.daily[0]?.totalTokens).toBe(7);
    expect(thirty?.totals.totalTokens).toBe(7);

    const {
      accounts: [one],
    } = await listDailyUsage(database, {
      days: 1,
      now: NOW,
      accountIds: ["claude-a"],
    });
    expect(one?.daily).toHaveLength(1);
    expect(one?.totals.totalTokens).toBe(0);
  });

  test("derives totals for historical rows without stored totals", async () => {
    await insertBucket({
      bucketStart: TODAY + 60_000,
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 2,
      cacheWriteTokens: 3,
    });

    const {
      accounts: [account],
    } = await listDailyUsage(database, {
      days: 30,
      now: NOW,
      accountIds: ["claude-a"],
    });

    expect(account?.daily.at(-1)).toMatchObject({
      inputTokens: 10,
      inputTotalTokens: 15,
      outputTokens: 4,
      cacheReadTokens: 2,
      cacheWriteTokens: 3,
      totalTokens: 19,
    });
  });

  test("returns several accounts in one call and filters by provider", async () => {
    await insertBucket({ bucketStart: TODAY, totalTokens: 10 });
    await insertBucket({
      bucketStart: TODAY,
      providerAccountId: "claude-b",
      totalTokens: 20,
    });
    await insertBucket({
      bucketStart: TODAY,
      providerAccountId: "codex-a",
      provider: "codex",
      totalTokens: 30,
    });

    const { accounts: all } = await listDailyUsage(database, {
      days: 7,
      now: NOW,
    });
    expect(
      all.map((account) => [
        account.providerAccountId,
        account.totals.totalTokens,
      ])
    ).toEqual([
      ["claude-a", 10],
      ["claude-b", 20],
      ["codex-a", 30],
    ]);

    const { accounts: claude } = await listDailyUsage(database, {
      days: 7,
      now: NOW,
      provider: "claude",
    });
    expect(claude.map((account) => account.providerAccountId)).toEqual([
      "claude-a",
      "claude-b",
    ]);

    const { accounts: picked } = await listDailyUsage(database, {
      days: 7,
      now: NOW,
      accountIds: ["claude-b", "missing"],
    });
    expect(picked.map((account) => account.providerAccountId)).toEqual([
      "claude-b",
    ]);
    expect(picked[0]?.daily).toHaveLength(7);
  });

  test("groups keys and accounts by the days of a UTC offset", async () => {
    await database.insert(apiKeys).values([
      { id: "key", key: "secret", label: "Laptop", createdAt: 1 },
      { id: "quiet", key: "other-secret", createdAt: 2 },
    ]);
    // Midnight at +05:30 is 18:30 UTC the day before.
    const midnight = TODAY - 330 * 60_000;
    await insertBucket({ bucketStart: midnight - 60_000, totalTokens: 1 });
    await insertBucket({ bucketStart: midnight, totalTokens: 10 });
    await insertBucket({
      bucketStart: NOW,
      providerAccountId: "claude-b",
      totalTokens: 100,
    });

    const read = (now: number) =>
      listDailyUsage(database, { days: 2, now, utcOffsetMinutes: 330 });
    const { keys, accounts } = await read(NOW);
    expect(keys).toMatchObject([
      {
        apiKeyId: "key",
        label: "Laptop",
        totals: { requestCount: 3, totalTokens: 111 },
        daily: [
          { date: "2026-10-13", dayStart: midnight - DAY_MS, totalTokens: 1 },
          { date: "2026-10-14", dayStart: midnight, totalTokens: 110 },
        ],
      },
      { apiKeyId: "quiet", label: null, totals: { requestCount: 0 } },
    ]);
    expect(
      accounts.map(({ daily }) => daily.map((day) => day.totalTokens))
    ).toEqual([
      [1, 10],
      [0, 100],
      [0, 0],
    ]);

    const nextDay = await read(TODAY + DAY_MS - 330 * 60_000);
    expect(nextDay.keys[0]?.daily.map((day) => day.date)).toEqual([
      "2026-10-14",
      "2026-10-15",
    ]);
  });
});
