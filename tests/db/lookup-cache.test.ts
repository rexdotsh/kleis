import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import type { Database } from "../../src/db";
import {
  createLookupCache,
  invalidateLookupCaches,
} from "../../src/db/lookup-cache";
import {
  createApiKey,
  findActiveApiKeyByValue,
  revokeApiKey,
} from "../../src/db/repositories/api-keys";
import * as schema from "../../src/db/schema";

describe("proxy lookup caches", () => {
  let client: ReturnType<typeof createClient> | undefined;
  let anchor: ReturnType<typeof createClient>;
  let database: Database;

  beforeEach(async () => {
    // libSQL transactions open new connections. Keep shared memory alive
    // until every connection in this fixture has finished.
    anchor = createClient({ url: "file::memory:?cache=shared" });
    client = createClient({ url: "file::memory:?cache=shared" });
    database = drizzle(client, { schema });
    await migrate(database, { migrationsFolder: "./drizzle/migrations" });
    await database.delete(schema.providerAccounts);
    await database.delete(schema.apiKeys);
  });

  afterEach(() => {
    client?.close();
    anchor.close();
  });

  test("serves repeat API key lookups from memory until a key write", async () => {
    const now = Date.now();
    const key = await createApiKey(database, { label: "laptop" }, now);

    expect((await findActiveApiKeyByValue(database, key.key, now))?.id).toBe(
      key.id
    );

    await revokeApiKey(database, key.id, now);
    expect(await findActiveApiKeyByValue(database, key.key, now)).toBeNull();
  });

  test("rejects a cached key once it expires", async () => {
    const now = Date.now();
    const key = await createApiKey(
      database,
      { label: "short", expiresAt: now + 1000 },
      now
    );

    expect(
      await findActiveApiKeyByValue(database, key.key, now)
    ).not.toBeNull();
    expect(
      await findActiveApiKeyByValue(database, key.key, now + 2000)
    ).toBeNull();
  });

  test("does not cache a lookup that finished after a write", async () => {
    const cache = createLookupCache<number>(60_000);
    const owner = {};
    let release: (() => void) | undefined;
    const slow = cache.get(
      owner,
      "key",
      () =>
        new Promise<number>((resolve) => {
          release = () => resolve(1);
        })
    );
    invalidateLookupCaches();
    release?.();
    expect(await slow).toBe(1);

    expect(await cache.get(owner, "key", () => Promise.resolve(2))).toBe(2);
  });
});
