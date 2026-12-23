import { createClient } from "@libsql/client";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import { findProviderAccountById } from "../../src/db/repositories/provider-accounts";
import * as schema from "../../src/db/schema";
import {
  refreshProviderAccount,
  stopProviderAccountRefreshes,
} from "../../src/domain/providers/provider-service";

test("shutdown saves a refresh that spent its token and starts no other", async () => {
  const client = createClient({ url: ":memory:" });
  const database = drizzle(client, { schema });
  await migrate(database, { migrationsFolder: "./drizzle/migrations" });
  await database.insert(schema.providerAccounts).values(
    ["exchanging", "locking"].map((id) => ({
      id,
      provider: "codex" as const,
      accessToken: `${id}-access`,
      refreshToken: `${id}-refresh`,
      expiresAt: 1,
      createdAt: 1,
      updatedAt: 1,
    }))
  );

  const exchangeStarted = Promise.withResolvers<undefined>();
  const upstream = Promise.withResolvers<undefined>();
  const spentTokens: (string | null)[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    spentTokens.push(
      new URLSearchParams(String(init?.body)).get("refresh_token")
    );
    exchangeStarted.resolve(undefined);
    await upstream.promise;
    return Response.json({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 864_000,
    });
  }) as unknown as typeof fetch;
  const exchanging = refreshProviderAccount(database, "exchanging", Date.now());
  await exchangeStarted.promise;

  const lockStarted = Promise.withResolvers<undefined>();
  const lock = Promise.withResolvers<undefined>();
  const execute = client.execute.bind(client) as (
    statement: unknown
  ) => ReturnType<typeof client.execute>;
  client.execute = (async (statement: { sql: string; args: unknown[] }) => {
    if (
      statement.sql.startsWith("update") &&
      statement.args.includes("locking")
    ) {
      lockStarted.resolve(undefined);
      await lock.promise;
    }
    return execute(statement);
  }) as typeof client.execute;
  const locking = refreshProviderAccount(database, "locking", Date.now());
  await lockStarted.promise;

  const stopped = stopProviderAccountRefreshes();
  upstream.resolve(undefined);
  await stopped;
  expect(await findProviderAccountById(database, "exchanging")).toMatchObject({
    refreshToken: "new-refresh",
  });
  await exchanging;

  lock.resolve(undefined);
  await expect(locking).rejects.toThrow("shutting down");
  expect(spentTokens).toEqual(["exchanging-refresh"]);
  expect(await findProviderAccountById(database, "locking")).toMatchObject({
    refreshToken: "locking-refresh",
    refreshLockToken: null,
    lastRefreshStatus: null,
  });
});
