import {
  afterEach,
  beforeEach,
  expect,
  jest,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/libsql/migrator";
import { Hono } from "hono";

// Run through database-outage.test.ts, which starts this file in its own
// process with an in-memory database.
if (
  process.env.TURSO_CONNECTION_URL !== ":memory:" ||
  process.env.TURSO_AUTH_TOKEN
) {
  throw new Error(
    "database outage scenarios need an unauthenticated in-memory database"
  );
}
const { db } = await import("../../src/db");
const { apiKeys } = await import("../../src/db/schema");
const { createApiKey, revokeApiKey } =
  await import("../../src/db/repositories/api-keys");
const {
  markProviderAccountNeedsReauthorization,
  updateProviderAccountTokens,
  upsertProviderAccount,
} = await import("../../src/db/repositories/provider-accounts");
const { installErrorHandler } = await import("../../src/http/error-handler");
const { requireProxyApiKey } =
  await import("../../src/http/middleware/api-key-auth");
const { modelsRoutes } = await import("../../src/http/routes/models");
const { proxyRoutes } = await import("../../src/http/routes/proxy");
await migrate(db, { migrationsFolder: "./drizzle/migrations" });

const app = new Hono();
installErrorHandler(app);
app.route("/", modelsRoutes);
app.use("/anthropic/v1/*", requireProxyApiKey);
app.route("/", proxyRoutes);

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const startedAt = Date.now();
const account = await upsertProviderAccount(db, {
  provider: "claude",
  accountId: "fake-account",
  accessToken: "fake-token-1",
  refreshToken: null,
  expiresAt: startedAt + 365 * 24 * 60 * MINUTE_MS,
  metadata: null,
  now: startedAt,
});

const originalFetch = globalThis.fetch;
const originalExecute = db.$client.execute;
let clock = startedAt;
let forwardedTokens: (string | null)[] = [];
let logs: ReturnType<typeof spyOn>[] = [];

const advance = (ms: number) => {
  clock += ms;
  setSystemTime(clock);
};
const breakDatabase = (
  fail: () => Promise<never> = () => Promise.reject(new Error("ECONNRESET"))
) => {
  db.$client.execute = fail;
};
const restoreDatabase = () => {
  db.$client.execute = originalExecute;
};
const createKey = () => createApiKey(db, {}, clock);
// A write from the other blue/green slot, which this process isn't told about.
const revokeElsewhere = (id: string) =>
  db.update(apiKeys).set({ revokedAt: clock }).where(eq(apiKeys.id, id));
const send = async (key: string): Promise<number> => {
  const response = await app.request("/anthropic/v1/messages", {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: "claude-fake", messages: [] }),
  });
  await response.text();
  return response.status;
};
const readModels = async (token: string | null): Promise<number> =>
  (await app.request(`/api/${token}/api.json`)).status;

beforeEach(() => {
  setSystemTime(clock);
  forwardedTokens = [];
  logs = (["warn", "error"] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => undefined)
  );
  globalThis.fetch = ((url, init) => {
    if (String(url).startsWith("https://models.dev/")) {
      return Promise.resolve(
        Response.json({ anthropic: { id: "anthropic", models: {} } })
      );
    }
    forwardedTokens.push(new Headers(init?.headers).get("authorization"));
    return Promise.resolve(Response.json({ content: [] }));
  }) as typeof fetch;
});

afterEach(() => {
  restoreDatabase();
  for (const log of logs) {
    log.mockRestore();
  }
  globalThis.fetch = originalFetch;
  jest.useRealTimers();
  setSystemTime();
});

test("a known key keeps proxying and listing models through an outage of up to an hour", async () => {
  const key = await createKey();
  expect(await send(key.key)).toBe(200);
  expect(await readModels(key.modelsDiscoveryToken)).toBe(200);

  breakDatabase();
  for (const minutes of [1, 10, 40]) {
    advance(minutes * MINUTE_MS);
    expect(await send(key.key)).toBe(200);
    expect(await readModels(key.modelsDiscoveryToken)).toBe(200);
    await expect(
      markProviderAccountNeedsReauthorization(
        db,
        account.id,
        account.accessToken,
        clock
      )
    ).rejects.toThrow();
    expect(await send(key.key)).toBe(200);
  }
  const logged = JSON.stringify(logs.map((log) => log.mock.calls));
  expect(logged).toContain("lookup_reload_failed");
  expect(logged).not.toContain(key.key);

  advance(10 * MINUTE_MS);
  forwardedTokens = [];
  expect(await send(key.key)).toBe(500);
  expect(forwardedTokens).toEqual([]);
});

test("a stalled database neither holds up a known key nor collects repeated reads", async () => {
  const key = await createKey();
  expect(await send(key.key)).toBe(200);
  advance(MINUTE_MS);
  jest.useFakeTimers({ now: clock });
  let reads = 0;
  breakDatabase(() => {
    reads++;
    // Runs out the time a request waits for this read.
    queueMicrotask(() => jest.advanceTimersByTime(2 * SECOND_MS));
    return new Promise<never>(() => undefined);
  });
  expect(await send(key.key)).toBe(200);
  // Past any deadline a lookup could set for itself.
  for (let minute = 0; minute < 3; minute++) {
    jest.advanceTimersByTime(MINUTE_MS);
    advance(MINUTE_MS);
    expect(await send(key.key)).toBe(200);
  }
  // One for the key and one for the account.
  expect(reads).toBe(2);
});

test("a key revoked by another process stops working within its 30-second TTL", async () => {
  const busy = await createKey();
  const idle = await createKey();
  expect(await send(busy.key)).toBe(200);
  expect(await send(idle.key)).toBe(200);
  await revokeElsewhere(busy.id);
  await revokeElsewhere(idle.id);

  advance(20 * SECOND_MS);
  await send(busy.key);
  advance(11 * SECOND_MS);
  forwardedTokens = [];
  expect(await send(busy.key)).toBe(401);
  expect(await send(idle.key)).toBe(401);
  expect(forwardedTokens).toEqual([]);
});

test("a key revoked during an outage stops working once the database answers", async () => {
  const key = await createKey();
  expect(await send(key.key)).toBe(200);
  await revokeElsewhere(key.id);
  breakDatabase();
  advance(10 * MINUTE_MS);
  expect(await send(key.key)).toBe(200);

  restoreDatabase();
  advance(6 * SECOND_MS);
  expect(await send(key.key)).toBe(401);
});

test("an unknown key never passes, and works soon after another process creates it", async () => {
  const known = await createKey();
  const later = `kleis_${"1".repeat(32)}`;
  expect(await send(known.key)).toBe(200);
  forwardedTokens = [];
  expect(await send(later)).toBe(401);

  breakDatabase();
  advance(MINUTE_MS);
  expect(await send(later)).toBe(500);
  expect(await send(`kleis_${"2".repeat(32)}`)).toBe(500);
  expect(forwardedTokens).toEqual([]);

  restoreDatabase();
  await db
    .insert(apiKeys)
    .values({ id: crypto.randomUUID(), key: later, createdAt: clock });
  expect(await send(later)).toBe(200);
});

test("the old key or token is never used after a local write, even if the database then fails", async () => {
  const revoked = await createKey();
  const kept = await createKey();
  expect(await send(revoked.key)).toBe(200);
  expect(await send(kept.key)).toBe(200);
  await revokeApiKey(db, revoked.id, clock);
  breakDatabase();
  expect(await send(revoked.key)).toBe(500);

  restoreDatabase();
  expect(await send(kept.key)).toBe(200);
  // The new token is stored, but reading the row back fails.
  db.$client.execute = ((statement: Parameters<typeof originalExecute>[0]) => {
    breakDatabase();
    return originalExecute.call(db.$client, statement);
  }) as typeof originalExecute;
  await expect(
    updateProviderAccountTokens(db, account.id, {
      accessToken: "fake-token-2",
      refreshToken: "unused",
      expiresAt: account.expiresAt,
      lastRefreshStatus: "success",
      now: clock,
    })
  ).rejects.toThrow();
  forwardedTokens = [];
  expect(await send(kept.key)).toBe(502);
  expect(forwardedTokens).toEqual([]);

  restoreDatabase();
  expect(await send(kept.key)).toBe(200);
  expect(forwardedTokens).toEqual(["Bearer fake-token-2"]);
});
