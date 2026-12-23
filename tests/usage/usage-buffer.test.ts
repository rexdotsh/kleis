import { createClient } from "@libsql/client";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import type { Database } from "../../src/db";
import {
  createApiKey,
  deleteRevokedApiKey,
  revokeApiKey,
  rotateApiKey,
} from "../../src/db/repositories/api-keys";
import {
  buildRequestUsageRow,
  buildTokenUsageRow,
  recordRequestUsage,
  recordTokenUsage,
} from "../../src/db/repositories/request-usage";
import * as schema from "../../src/db/schema";
import { requestUsageBuckets, usageQuarterHours } from "../../src/db/schema";
import { createUsageBuffer } from "../../src/usage/usage-buffer";

const anchor = Date.parse("2026-10-01T12:00:30Z");
const base = {
  providerAccountId: "account",
  provider: "claude" as const,
  endpoint: "messages" as const,
  model: "claude-opus-5-5",
};
const okRequest = {
  ...base,
  source: "upstream" as const,
  statusCode: 200,
  durationMs: 900,
  occurredAt: anchor,
};
const rateLimitedRequest = {
  ...base,
  source: "upstream" as const,
  statusCode: 429,
  durationMs: 120,
  occurredAt: anchor + 5000,
};
const failedRequest = {
  ...base,
  source: "proxy" as const,
  statusCode: 502,
  durationMs: 40,
  occurredAt: anchor + 70_000,
};
const streamTokens = [
  {
    ...base,
    occurredAt: anchor,
    tokenUsage: {
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 300,
      cacheWriteTokens: 5,
    },
  },
  {
    ...base,
    occurredAt: anchor + 6000,
    tokenUsage: {
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 3,
      cacheWriteTokens: 4,
      reasoningTokens: 7,
    },
  },
] as const;

describe("usage buffer", () => {
  const clients: ReturnType<typeof createClient>[] = [];

  const openDatabase = async (url = ":memory:") => {
    const client = createClient({ url });
    clients.push(client);
    const database = drizzle(client, { schema });
    await migrate(database, { migrationsFolder: "./drizzle/migrations" });
    const { id: apiKeyId } = await createApiKey(database, {}, anchor);
    return { client, database, apiKeyId };
  };

  const readBuckets = (database: Database) =>
    database
      .select()
      .from(requestUsageBuckets)
      .orderBy(requestUsageBuckets.bucketStart);

  const readQuarterHours = (database: Database) =>
    database
      .select()
      .from(usageQuarterHours)
      .orderBy(usageQuarterHours.bucketStart);

  afterEach(() => {
    setSystemTime();
    for (const client of clients.splice(0)) client.close();
  });

  test("writes the same buckets as recording each request directly", async () => {
    const { database, apiKeyId } = await openDatabase();
    const requests = [okRequest, rateLimitedRequest, failedRequest].map(
      (input) => ({ ...input, apiKeyId })
    );
    const tokens = streamTokens.map((input) => ({ ...input, apiKeyId }));
    for (const input of requests) await recordRequestUsage(database, input);
    for (const input of tokens) await recordTokenUsage(database, input);
    const direct = await readBuckets(database);
    await database.delete(requestUsageBuckets);

    const buffer = createUsageBuffer(database, { flushIntervalMs: 60_000 });
    for (const input of requests) buffer.add(buildRequestUsageRow(input));
    for (const input of tokens) buffer.add(buildTokenUsageRow(input));
    expect(buffer.pendingRows()).toBe(2);
    await buffer.flush();

    expect(buffer.pendingRows()).toBe(0);
    const buffered = await readBuckets(database);
    expect(buffered).toEqual(direct);
    expect(buffered[0]).toMatchObject({
      requestCount: 2,
      successCount: 1,
      rateLimitCount: 1,
      totalLatencyMs: 1020,
      maxLatencyMs: 900,
      inputTotalTokens: 323,
      reasoningTokens: 7,
    });
  });

  test("adds to buckets already in the database", async () => {
    const { database, apiKeyId } = await openDatabase();
    await recordRequestUsage(database, { ...okRequest, apiKeyId });
    const buffer = createUsageBuffer(database, { flushIntervalMs: 60_000 });
    buffer.add(buildRequestUsageRow({ ...rateLimitedRequest, apiKeyId }));
    await buffer.flush();

    expect((await readBuckets(database))[0]).toMatchObject({
      requestCount: 2,
      maxLatencyMs: 900,
      lastRequestAt: anchor + 5000,
    });
  });

  test("adds every minute to its quarter hour", async () => {
    const { database, apiKeyId } = await openDatabase();
    const buffer = createUsageBuffer(database, { flushIntervalMs: 60_000 });
    const quarterHour = Date.parse("2026-10-01T12:00:00Z");
    for (const minute of [0, 14, 15]) {
      const occurredAt = quarterHour + minute * 60_000;
      buffer.add(buildRequestUsageRow({ ...okRequest, apiKeyId, occurredAt }));
      buffer.add(
        buildTokenUsageRow({ ...streamTokens[0], apiKeyId, occurredAt })
      );
      await buffer.flush();
    }

    expect(await readBuckets(database)).toHaveLength(3);
    expect(await readQuarterHours(database)).toMatchObject([
      {
        bucketStart: quarterHour,
        requestCount: 2,
        totalLatencyMs: 1800,
        maxLatencyMs: 900,
        totalTokens: 670,
        lastRequestAt: quarterHour + 14 * 60_000,
      },
      {
        bucketStart: quarterHour + 15 * 60_000,
        requestCount: 1,
        totalTokens: 335,
      },
    ]);
  });

  test("retries a failed second chunk without counting the first twice", async () => {
    const { database, apiKeyId } = await openDatabase();
    await database.run(sql`
      create trigger reject_last before insert on request_usage_buckets
      when new.model = 'last'
      begin select raise(abort, 'failed second chunk'); end
    `);
    const buffer = createUsageBuffer(database, { flushIntervalMs: 60_000 });
    for (let i = 0; i < 100; i++) {
      buffer.add(
        buildRequestUsageRow({ ...okRequest, apiKeyId, model: `model-${i}` })
      );
    }
    buffer.add(buildRequestUsageRow({ ...okRequest, apiKeyId, model: "last" }));

    await buffer.flush();
    expect(buffer.pendingRows()).toBe(101);
    expect(await readBuckets(database)).toHaveLength(0);
    expect(await readQuarterHours(database)).toHaveLength(0);

    await database.run(sql`drop trigger reject_last`);
    await buffer.flush();
    expect(buffer.pendingRows()).toBe(0);
    const rows = await readBuckets(database);
    expect(rows).toHaveLength(101);
    expect(rows.every((row) => row.requestCount === 1)).toBe(true);
    expect(await readQuarterHours(database)).toHaveLength(101);
  });

  const loseResponses = (client: ReturnType<typeof createClient>) => {
    const batch = client.batch.bind(client);
    const lost = { remaining: 0 };
    client.batch = async (statements, mode) => {
      const results = await batch(statements, mode);
      if (lost.remaining > 0) {
        lost.remaining -= 1;
        throw new Error("read ECONNRESET");
      }
      return results;
    };
    return lost;
  };

  test("counts a batch once when its response is lost", async () => {
    const { client, database, apiKeyId } = await openDatabase();
    const lost = loseResponses(client);
    const buffers = [0, 1].map(() =>
      createUsageBuffer(database, { flushIntervalMs: 60_000 })
    );
    const addToEach = () => {
      for (const buffer of buffers) {
        buffer.add(buildRequestUsageRow({ ...okRequest, apiKeyId }));
      }
    };
    const flushEach = async () => {
      for (const buffer of buffers) await buffer.flush();
    };

    addToEach();
    await flushEach();
    addToEach();
    lost.remaining = 4;
    await flushEach();
    addToEach();
    await flushEach();
    await flushEach();

    expect(buffers.map((buffer) => buffer.pendingRows())).toEqual([0, 0]);
    expect(await readBuckets(database)).toMatchObject([{ requestCount: 6 }]);
    expect(await readQuarterHours(database)).toMatchObject([
      { requestCount: 6 },
    ]);
  });

  test("never resends a batch whose writer has been cleared out", async () => {
    const { client, database, apiKeyId } = await openDatabase();
    const [disconnected, other] = [0, 1].map(() =>
      createUsageBuffer(database, { flushIntervalMs: 60_000 })
    );
    setSystemTime(anchor);
    disconnected?.add(buildRequestUsageRow({ ...okRequest, apiKeyId }));
    loseResponses(client).remaining = 1;
    await disconnected?.flush();

    setSystemTime(anchor + 8 * 86_400_000);
    other?.add(buildRequestUsageRow({ ...okRequest, apiKeyId }));
    await other?.flush();
    expect(await database.select().from(schema.usageWriters)).toHaveLength(1);

    disconnected?.add(buildRequestUsageRow({ ...okRequest, apiKeyId }));
    await disconnected?.flush();
    expect(disconnected?.pendingRows()).toBe(0);
    expect(await readBuckets(database)).toMatchObject([{ requestCount: 3 }]);
  });

  test("keeps writing after an expired batch was all there was", async () => {
    const { client, database, apiKeyId } = await openDatabase();
    const buffer = createUsageBuffer(database, { flushIntervalMs: 60_000 });
    setSystemTime(anchor);
    buffer.add(buildRequestUsageRow({ ...okRequest, apiKeyId }));
    loseResponses(client).remaining = 1;
    await buffer.flush();

    setSystemTime(anchor + 2 * 86_400_000);
    await buffer.flush();
    expect(buffer.pendingRows()).toBe(0);

    buffer.add(buildRequestUsageRow({ ...okRequest, apiKeyId }));
    await buffer.flush();
    expect(buffer.pendingRows()).toBe(0);
    expect(await readBuckets(database)).toMatchObject([{ requestCount: 2 }]);
  });

  test("drops buffered requests and late stream tokens only for permanently deleted keys", async () => {
    // Keep the in-memory database alive across the deletion transaction.
    const url = "file::memory:?cache=shared";
    clients.push(createClient({ url }));
    const { database, apiKeyId } = await openDatabase(url);
    const { id: deleted } = await createApiKey(database, {}, anchor);
    const buffer = createUsageBuffer(database, { flushIntervalMs: 60_000 });
    for (const id of [deleted, apiKeyId]) {
      await recordRequestUsage(database, { ...failedRequest, apiKeyId: id });
      buffer.add(buildRequestUsageRow({ ...okRequest, apiKeyId: id }));
    }
    await rotateApiKey(database, apiKeyId);
    await revokeApiKey(database, deleted, anchor + 1);
    expect(await deleteRevokedApiKey(database, deleted)).toBe("deleted");
    await buffer.flush();

    await revokeApiKey(database, apiKeyId, anchor + 2);
    for (const id of [deleted, apiKeyId]) {
      buffer.add(buildTokenUsageRow({ ...streamTokens[0], apiKeyId: id }));
    }
    await buffer.flush();
    expect(await readBuckets(database)).toMatchObject([
      { apiKeyId, requestCount: 1, totalTokens: 335 },
      { apiKeyId, requestCount: 1, totalTokens: 0 },
    ]);
    expect(await readQuarterHours(database)).toMatchObject([
      { apiKeyId, requestCount: 2, totalTokens: 335 },
    ]);
  });

  test("drops a key's quarter hours when an older server deletes it", async () => {
    const { database, apiKeyId } = await openDatabase();
    await recordRequestUsage(database, { ...okRequest, apiKeyId });
    expect(await readQuarterHours(database)).toHaveLength(1);

    // Servers from before usage_quarter_hours only clear these two tables.
    await database
      .delete(requestUsageBuckets)
      .where(eq(requestUsageBuckets.apiKeyId, apiKeyId));
    await database
      .delete(schema.apiKeys)
      .where(eq(schema.apiKeys.id, apiKeyId));

    expect(await readQuarterHours(database)).toBeEmpty();
  });
});
