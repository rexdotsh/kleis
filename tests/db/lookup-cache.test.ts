import { createClient, type InStatement } from "@libsql/client";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import type { Database } from "../../src/db";
import {
  createApiKey,
  findActiveApiKeyByValue,
  revokeApiKey,
} from "../../src/db/repositories/api-keys";
import {
  setPrimaryProviderAccount,
  setProviderAccountsEnabled,
  updateProviderAccountTokens,
  upsertProviderAccount,
} from "../../src/db/repositories/provider-accounts";
import * as schema from "../../src/db/schema";
import { getRoutableProviderAccount } from "../../src/domain/providers/provider-service";

describe("proxy lookup caches", () => {
  let client: ReturnType<typeof createClient>;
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
    setSystemTime();
    client.close();
    anchor.close();
  });

  const addAccount = (accountId: string, now: number) =>
    upsertProviderAccount(database, {
      provider: "codex",
      accountId,
      label: accountId,
      accessToken: `token-${accountId}`,
      refreshToken: "refresh",
      expiresAt: now + 3_600_000,
      metadata: {
        provider: "codex",
        chatgptAccountId: accountId,
        email: `${accountId}@example.com`,
      },
      now,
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

  test("routes to the new primary account right after it changes", async () => {
    const now = Date.now();
    const first = await addAccount("first", now);
    const second = await addAccount("second", now);
    await setPrimaryProviderAccount(database, first.id);

    expect((await getRoutableProviderAccount(database, "codex", now))?.id).toBe(
      first.id
    );

    await setPrimaryProviderAccount(database, second.id);
    expect((await getRoutableProviderAccount(database, "codex", now))?.id).toBe(
      second.id
    );

    await setProviderAccountsEnabled(database, "codex", false, now);
    expect(await getRoutableProviderAccount(database, "codex", now)).toBeNull();
  });

  test.each([
    ["with nothing cached", 0],
    ["reloading an old row", 60_000],
  ])(
    "a lookup %s never returns credentials replaced while it waited",
    async (_case, cachedForMs) => {
      const now = Date.now();
      const account = await addAccount("replaced", now);
      if (cachedForMs) {
        await getRoutableProviderAccount(database, "codex", now);
        setSystemTime(now + cachedForMs);
      }
      const started = Promise.withResolvers<undefined>();
      const held = Promise.withResolvers<undefined>();
      const execute = client.execute.bind(client);
      const read = spyOn(client, "execute").mockImplementationOnce((async (
        statement: InStatement
      ) => {
        const result = await execute(statement);
        started.resolve(undefined);
        await held.promise;
        return result;
      }) as typeof client.execute);
      try {
        const waiting = getRoutableProviderAccount(database, "codex", now);
        await started.promise;
        await updateProviderAccountTokens(database, account.id, {
          accessToken: "token-new",
          refreshToken: "refresh-new",
          expiresAt: account.expiresAt,
          lastRefreshStatus: "success",
          now,
        });
        held.resolve(undefined);
        expect((await waiting)?.accessToken).toBe("token-new");
      } finally {
        read.mockRestore();
      }
    }
  );

  test.each(["fails", "stalls"])(
    "a reload that %s never brings back credentials replaced by a write that lost its response",
    async (outcome) => {
      const now = Date.now();
      const account = await addAccount("replaced", now);
      await getRoutableProviderAccount(database, "codex", now);
      setSystemTime(now + 60_000);
      const started = Promise.withResolvers<undefined>();
      const reload = Promise.withResolvers<never>();
      const execute = client.execute.bind(client);
      const query = spyOn(client, "execute").mockImplementationOnce((() => {
        started.resolve(undefined);
        return reload.promise;
      }) as typeof client.execute);
      try {
        const waiting = getRoutableProviderAccount(database, "codex", now);
        await started.promise;
        query.mockImplementationOnce((async (statement: InStatement) => {
          await execute(statement);
          throw new Error("ECONNRESET");
        }) as typeof client.execute);
        await expect(
          updateProviderAccountTokens(database, account.id, {
            accessToken: "token-new",
            refreshToken: "refresh-new",
            expiresAt: account.expiresAt,
            lastRefreshStatus: "success",
            now,
          })
        ).rejects.toThrow();
        const later = await getRoutableProviderAccount(database, "codex", now);
        expect(later?.accessToken).toBe("token-new");
        if (outcome === "fails") {
          reload.reject(new Error("ECONNRESET"));
        }
        expect((await waiting)?.accessToken).toBe("token-new");
      } finally {
        query.mockRestore();
      }
    }
  );
});
