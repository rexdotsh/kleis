import { createClient } from "@libsql/client";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import type { Database } from "../../src/db";
import {
  createApiKey,
  deleteRevokedApiKey,
  revokeApiKey,
} from "../../src/db/repositories/api-keys";
import { recordRequestUsage } from "../../src/db/repositories/request-usage";
import * as schema from "../../src/db/schema";
import {
  readApiKeyUsageDetail,
  readDashboardUsage,
  readUsageGroups,
} from "../../src/usage/usage-cache";

const NOW = Date.UTC(2026, 9, 14, 15, 30);
const HOUR_MS = 3_600_000;

describe("usage view cache", () => {
  let client: ReturnType<typeof createClient>;
  let anchor: ReturnType<typeof createClient>;
  let database: Database;

  beforeEach(async () => {
    setSystemTime(NOW);
    // libSQL transactions open new connections. Keep shared memory alive
    // until every connection in this fixture has finished.
    anchor = createClient({ url: "file::memory:?cache=shared" });
    client = createClient({ url: "file::memory:?cache=shared" });
    database = drizzle(client, { schema });
    await migrate(database, { migrationsFolder: "./drizzle/migrations" });
    await database.delete(schema.requestUsageBuckets);
    await database.delete(schema.apiKeys);
  });

  afterEach(() => {
    setSystemTime();
    client.close();
    anchor.close();
  });

  const request = (apiKeyId: string, occurredAt: number) =>
    recordRequestUsage(database, {
      apiKeyId,
      providerAccountId: "claude-account",
      provider: "claude",
      endpoint: "messages",
      model: "claude-opus",
      source: "upstream",
      statusCode: 200,
      durationMs: 10,
      occurredAt,
    });

  const requestCount = async (apiKeyId: string, windowMs: number) =>
    (await readApiKeyUsageDetail(database, apiKeyId, NOW - windowMs))?.totals
      .requestCount;

  test("shares one read until it expires", async () => {
    const { id } = await createApiKey(database, {}, NOW);
    await request(id, NOW);

    const [first, second] = await Promise.all([
      readUsageGroups(database, NOW - HOUR_MS),
      readUsageGroups(database, NOW - HOUR_MS),
    ]);
    expect(second).toBe(first);

    await request(id, NOW);
    expect(await requestCount(id, HOUR_MS)).toBe(2);
    await request(id, NOW);
    expect(await requestCount(id, HOUR_MS)).toBe(2);
    setSystemTime(NOW + 15_000);
    expect(await requestCount(id, HOUR_MS)).toBe(3);
  });

  test("keeps keys and windows apart", async () => {
    const { id: busy } = await createApiKey(database, {}, NOW);
    const { id: quiet } = await createApiKey(database, {}, NOW);
    await request(busy, NOW);
    await request(busy, NOW - 2 * HOUR_MS);

    expect(await requestCount(busy, HOUR_MS)).toBe(1);
    expect(await requestCount(busy, 3 * HOUR_MS)).toBe(2);
    expect(await requestCount(quiet, 3 * HOUR_MS)).toBe(0);
  });

  test("reads the dashboard again once its previous window moves on", async () => {
    const windowMs = 90_000;
    const { id } = await createApiKey(database, {}, NOW);
    await request(id, NOW - 2 * 60_000);
    const previousRequests = async (sinceMs: number) =>
      (await readDashboardUsage(database, sinceMs, windowMs)).previousTotals
        .requestCount;

    expect(await previousRequests(NOW + 20_000)).toBe(1);
    expect(await previousRequests(NOW + 30_000)).toBe(0);
  });

  test("drops a deleted key's usage at once", async () => {
    const { id } = await createApiKey(database, {}, NOW);
    await request(id, NOW);
    expect(await requestCount(id, HOUR_MS)).toBe(1);
    expect(await readUsageGroups(database, NOW - HOUR_MS)).toHaveLength(1);

    await revokeApiKey(database, id, NOW);
    await deleteRevokedApiKey(database, id);

    expect(await requestCount(id, HOUR_MS)).toBeUndefined();
    expect(await readUsageGroups(database, NOW - HOUR_MS)).toBeEmpty();
  });
});
