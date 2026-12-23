import { expect, test } from "bun:test";
import { migrate } from "drizzle-orm/libsql/migrator";

if (process.env.TURSO_CONNECTION_URL !== ":memory:") {
  throw new Error("Shutdown scenarios require TURSO_CONNECTION_URL=:memory:");
}

const { db } = await import("../../src/db");
await migrate(db, { migrationsFolder: "./drizzle/migrations" });
const { providerAccounts } = await import("../../src/db/schema");
const { createApiKey } = await import("../../src/db/repositories/api-keys");
const { findProviderAccountById } =
  await import("../../src/db/repositories/provider-accounts");
const { refreshProviderAccount, settleProviderAccountRefreshes } =
  await import("../../src/domain/providers/provider-service");
const { gracefulShutdown } = await import("../../src/http/graceful-shutdown");
const { default: app } = await import("../../src/index");

test("a draining process saves a running refresh and starts no other", async () => {
  const now = Date.now();
  const account = (id: string, expiresAt: number, isPrimary: boolean) => ({
    id,
    provider: "codex" as const,
    isPrimary,
    accessToken: `${id}-access`,
    refreshToken: `${id}-refresh`,
    expiresAt,
    lastRefreshAt: now - 56 * 60_000,
    lastRefreshStatus: "success",
    createdAt: 1,
    updatedAt: 1,
  });
  await db
    .insert(providerAccounts)
    .values([
      account("exchanging", now - 1, false),
      account("routed", now + 4 * 60_000, true),
    ]);
  const { key } = await createApiKey(db, { label: "fake" }, now);

  const exchangeStarted = Promise.withResolvers<undefined>();
  const exchange = Promise.withResolvers<undefined>();
  const spentTokens: (string | null)[] = [];
  const sentCredentials: (string | null)[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (!String(url).endsWith("/oauth/token")) {
      sentCredentials.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ error: { message: "expired" } }, { status: 401 });
    }
    spentTokens.push(
      new URLSearchParams(String(init?.body)).get("refresh_token")
    );
    exchangeStarted.resolve(undefined);
    await exchange.promise;
    return Response.json({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 864_000,
    });
  }) as unknown as typeof fetch;
  const exchanging = refreshProviderAccount(db, "exchanging", now);
  await exchangeStarted.promise;

  // The request below is about to refresh its account when the drain starts.
  const lockStarted = Promise.withResolvers<undefined>();
  const lock = Promise.withResolvers<undefined>();
  const execute = db.$client.execute.bind(db.$client) as (
    statement: unknown
  ) => ReturnType<typeof db.$client.execute>;
  db.$client.execute = (async (statement: { sql: string; args: unknown[] }) => {
    if (
      statement.sql.startsWith("update") &&
      statement.args.includes("routed")
    ) {
      lockStarted.resolve(undefined);
      await lock.promise;
    }
    return execute(statement);
  }) as typeof db.$client.execute;
  const server = {
    pendingRequests: 1,
    stop: () => Promise.resolve(),
    timeout: () => undefined,
  };
  const responding = app.fetch(
    new Request("http://kleis.test/openai/v1/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "gpt-fake", input: "hi", stream: true }),
    }),
    server as unknown as Bun.Server<unknown>
  );
  await lockStarted.promise;

  const drained = gracefulShutdown.drain({ graceMs: 0, timeoutMs: 60_000 });
  lock.resolve(undefined);
  expect((await responding).status).toBe(401);
  expect(sentCredentials).toEqual(["Bearer routed-access"]);
  expect(await findProviderAccountById(db, "routed")).toMatchObject({
    refreshToken: "routed-refresh",
    refreshLockToken: null,
    lastRefreshStatus: "success",
  });

  exchange.resolve(undefined);
  await exchanging;
  await settleProviderAccountRefreshes();
  expect(await findProviderAccountById(db, "exchanging")).toMatchObject({
    refreshToken: "new-refresh",
  });
  expect(spentTokens).toEqual(["exchanging-refresh"]);
  server.pendingRequests = 0;
  await drained;
});
