import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Database } from "../../src/db";
import { getProviderAccountUsageDetail } from "../../src/db/repositories/account-usage";
import {
  createApiKey,
  deleteRevokedApiKey,
  revokeApiKey,
} from "../../src/db/repositories/api-keys";
import { listDailyUsage } from "../../src/db/repositories/daily-usage";
import { getDashboardUsage } from "../../src/db/repositories/dashboard-usage";
import {
  buildRequestUsageRow,
  buildTokenUsageRow,
  getApiKeyUsageDetail,
  summarizeApiKeyUsage,
} from "../../src/db/repositories/request-usage";
import {
  listUsageGroups,
  repairQuarterHours,
} from "../../src/db/repositories/usage-rollups";
import * as schema from "../../src/db/schema";
import { createUsageBuffer } from "../../src/usage/usage-buffer";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const QUARTER = Date.UTC(2026, 9, 14, 15, 30);

const accounts = [
  { id: "claude-account", provider: "claude", endpoint: "messages" },
  { id: "codex-account", provider: "codex", endpoint: "responses" },
] as const;

describe("usage views answer the same with and without quarter hours", () => {
  let directory: string;
  let client: ReturnType<typeof createClient>;
  const minutesClient = createClient({ url: ":memory:" });
  let minutesOnly: Database;
  let withQuarterHours: Database;
  let apiKeyId: string;

  beforeAll(async () => {
    // A file, because deleting a key opens another connection.
    directory = await mkdtemp(join(tmpdir(), "kleis-usage-"));
    client = createClient({ url: `file:${join(directory, "test.db")}` });
    const database = drizzle(client, { schema });
    await migrate(database, { migrationsFolder: "./drizzle/migrations" });
    for (const { id, provider } of accounts) {
      await database.insert(schema.providerAccounts).values({
        id,
        provider,
        accessToken: "access",
        refreshToken: "refresh",
        expiresAt: QUARTER,
        createdAt: 1,
        updatedAt: 1,
      });
    }
    ({ id: apiKeyId } = await createApiKey(database, {}, 1));
    const { id: deletedKeyId } = await createApiKey(database, {}, 1);
    const keyIds = [apiKeyId, deletedKeyId];

    // Usage from before quarter hours, around the edges of every window.
    const windowStarts = [HOUR_MS, 7 * HOUR_MS, DAY_MS, 7 * DAY_MS, 30 * DAY_MS]
      .flatMap((windowMs) => [windowMs, 2 * windowMs])
      .map((age) => QUARTER - age);
    await database.insert(schema.requestUsageBuckets).values(
      windowStarts
        .flatMap((start) =>
          Array.from({ length: 32 }, (_, index) => {
            const { id, provider, endpoint } = accounts[index % 2 ? 1 : 0];
            return {
              bucketStart: start + (index - 16) * MINUTE_MS,
              apiKeyId: keyIds[index % 3 ? 0 : 1] ?? "",
              providerAccountId: id,
              provider,
              endpoint,
              model: `model-${index % 5}`,
              requestCount: index + 1,
              successCount: index,
              serverErrorCount: 1,
              totalLatencyMs: index * 100,
              maxLatencyMs: index * 7,
              inputTokens: index,
              outputTokens: 2 * index,
              cacheReadTokens: 3,
              cacheRepaidMainExpiredTokens: index,
              ...(index % 4
                ? { inputTotalTokens: 50, reasoningTokens: 5, totalTokens: 99 }
                : {}),
              lastRequestAt: start + (index - 16) * MINUTE_MS + index,
            };
          })
        )
        .filter(
          (row, index, rows) =>
            rows.findIndex(
              (other) =>
                other.bucketStart === row.bucketStart &&
                other.model === row.model
            ) === index
        )
    );

    // Two servers write before and after the repair, and some of their
    // responses are lost.
    const batch = client.batch.bind(client);
    let flushes = 0;
    const servers = [0, 1].map(() =>
      createUsageBuffer(database, { flushIntervalMs: HOUR_MS })
    );
    const writeUsage = async () => {
      client.batch = async (statements, mode) => {
        const results = await batch(statements, mode);
        flushes += 1;
        if (flushes % 3 === 0) throw new Error("read ECONNRESET");
        return results;
      };
      for (const [index, server] of servers.entries()) {
        const { id, provider, endpoint } = accounts[index ? 1 : 0];
        for (const age of [0, 3, 14, 15, 16, 2 * 24 * 60 + 5]) {
          for (const keyId of keyIds) {
            const usage = {
              apiKeyId: keyId,
              providerAccountId: id,
              provider,
              endpoint,
              model: "model-1",
              occurredAt: QUARTER - age * MINUTE_MS,
            };
            server.add(
              buildRequestUsageRow({
                ...usage,
                source: "upstream",
                statusCode: 200,
                durationMs: age + 1,
              })
            );
            // Tokens arrive when the stream ends, often minutes later.
            await server.flush();
            server.add(
              buildTokenUsageRow({
                ...usage,
                tokenUsage: {
                  inputTokens: age,
                  outputTokens: 10,
                  cacheReadTokens: 4,
                  cacheWriteTokens: 1,
                },
              })
            );
          }
        }
        while (server.pendingRows()) await server.flush();
      }
      client.batch = batch;
    };
    await writeUsage();
    await repairQuarterHours(database);
    await writeUsage();
    await revokeApiKey(database, deletedKeyId, QUARTER);
    await deleteRevokedApiKey(database, deletedKeyId);

    withQuarterHours = database;
    expect(await repairQuarterHours(database)).toEqual({ days: 0 });

    // A copy that never repaired its minutes.
    minutesOnly = drizzle(minutesClient, { schema });
    await migrate(minutesOnly, { migrationsFolder: "./drizzle/migrations" });
    await minutesOnly
      .insert(schema.apiKeys)
      .values(await database.select().from(schema.apiKeys));
    await minutesOnly
      .insert(schema.providerAccounts)
      .values(await database.select().from(schema.providerAccounts));
    const minutes = await database.select().from(schema.requestUsageBuckets);
    await minutesOnly
      .insert(schema.requestUsageBuckets)
      .values(minutes.map((row) => ({ ...row, rolledUpAmount: 0 })));
  });

  afterAll(async () => {
    client.close();
    minutesClient.close();
    await rm(directory, { recursive: true });
  });

  const expectSameAnswer = async <View>(
    read: (database: Database) => Promise<View>
  ): Promise<View> => {
    const expected = await read(minutesOnly);
    expect(await read(withQuarterHours)).toEqual(expected);
    return expected;
  };

  test.each([HOUR_MS, 7 * HOUR_MS, DAY_MS, 7 * DAY_MS, 30 * DAY_MS])(
    "over %d ms",
    async (windowMs) => {
      for (const minutesPast of [0, 1, 8, 14]) {
        const since = QUARTER + minutesPast * MINUTE_MS + 17_000 - windowMs;
        const keys = await expectSameAnswer(async (database) =>
          summarizeApiKeyUsage(await listUsageGroups(database, since))
        );
        expect(keys.map((key) => key.apiKeyId)).toEqual([apiKeyId]);
        const dashboard = await expectSameAnswer((database) =>
          getDashboardUsage(database, since, windowMs)
        );
        expect(dashboard.previousTotals.requestCount).toBeGreaterThan(0);
        await expectSameAnswer((database) =>
          getApiKeyUsageDetail(database, apiKeyId, since)
        );
        for (const { id } of accounts) {
          await expectSameAnswer((database) =>
            getProviderAccountUsageDetail(database, id, since)
          );
        }
      }
    }
  );

  test.each([0, 330, 345, -210])(
    "over days at UTC%d minutes",
    async (utcOffsetMinutes) => {
      const { keys } = await expectSameAnswer((database) =>
        listDailyUsage(database, { days: 31, now: QUARTER, utcOffsetMinutes })
      );
      expect(keys[0]?.totals.requestCount).toBeGreaterThan(0);
    }
  );

  test("includes an older server's usage before and after its repair", async () => {
    // The window starts within the minute that the older server writes.
    const since = QUARTER - DAY_MS + 17_000;
    const countRequests = async () => {
      const [key] = summarizeApiKeyUsage(
        await listUsageGroups(withQuarterHours, since)
      );
      return key?.requestCount ?? 0;
    };
    const before = await countRequests();
    // Older servers leave rolledUpAmount alone.
    await withQuarterHours.insert(schema.requestUsageBuckets).values({
      bucketStart: QUARTER - DAY_MS,
      apiKeyId,
      providerAccountId: accounts[0].id,
      provider: accounts[0].provider,
      endpoint: accounts[0].endpoint,
      model: "older-server",
      requestCount: 1000,
      lastRequestAt: QUARTER - DAY_MS,
    });

    expect(await countRequests()).toBe(before + 1000);
    expect(await repairQuarterHours(withQuarterHours)).toEqual({ days: 1 });
    expect(await countRequests()).toBe(before + 1000);
  });

  test("counts a deleted key's leftovers the same from minutes and quarter hours", async () => {
    const since = Date.UTC(2027, 0, 1);
    const requests = async (from: number) => {
      const groups = await listUsageGroups(withQuarterHours, from);
      return groups.reduce((total, group) => total + group.requestCount, 0);
    };
    // Older servers leave rolledUpAmount alone.
    const addOnOlderServer = (keyId: string, requestCount: number) =>
      withQuarterHours.insert(schema.requestUsageBuckets).values({
        bucketStart: since + MINUTE_MS,
        apiKeyId: keyId,
        providerAccountId: accounts[0].id,
        provider: accounts[0].provider,
        endpoint: accounts[0].endpoint,
        requestCount,
        lastRequestAt: since + MINUTE_MS,
      });

    await addOnOlderServer("deleted-key", 7);
    await repairQuarterHours(withQuarterHours);
    expect(await requests(since)).toBe(0);
    expect(await requests(since + MINUTE_MS)).toBe(0);

    await addOnOlderServer(apiKeyId, 1);
    expect(await requests(since)).toBe(1);
    await repairQuarterHours(withQuarterHours);
    expect(await requests(since)).toBe(1);
    expect(await requests(since + MINUTE_MS)).toBe(1);
  });
});
