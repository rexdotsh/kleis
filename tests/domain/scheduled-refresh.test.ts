import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import type { Database } from "../../src/db";
import { findProviderAccountById } from "../../src/db/repositories/provider-accounts";
import { providerAccounts } from "../../src/db/schema";
import * as schema from "../../src/db/schema";
import { refreshProviderAccount } from "../../src/domain/providers/provider-service";
import { refreshDueProviderAccounts } from "../../src/domain/providers/scheduled-refresh";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

describe("scheduled provider account refresh", () => {
  const originalFetch = globalThis.fetch;
  let client: ReturnType<typeof createClient>;
  let database: Database;
  let refreshedTokens: string[];

  const insertAccount = (input: {
    id: string;
    provider?: "codex" | "claude";
    lastRefreshAt: number | null;
    lastRefreshStatus?: string;
    createdAt?: number;
  }) => {
    const now = Date.now();
    return database.insert(providerAccounts).values({
      id: input.id,
      provider: input.provider ?? "codex",
      accountId: `acct-${input.id}`,
      label: input.id,
      accessToken: `${input.id}-access`,
      refreshToken: `${input.id}-refresh`,
      expiresAt: now + 3 * DAY_MS,
      lastRefreshAt: input.lastRefreshAt,
      lastRefreshStatus: input.lastRefreshStatus ?? null,
      createdAt: input.createdAt ?? now - 30 * DAY_MS,
      updatedAt: now,
    });
  };

  beforeEach(async () => {
    client = createClient({ url: ":memory:" });
    database = drizzle(client, { schema });
    await migrate(database, { migrationsFolder: "./drizzle/migrations" });
    refreshedTokens = [];
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      const refreshToken =
        new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
      refreshedTokens.push(refreshToken);
      return Promise.resolve(
        Response.json({
          access_token: `${refreshToken}-new-access`,
          refresh_token: `${refreshToken}-rotated`,
          expires_in: 864_000,
        })
      );
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    client.close();
  });

  test("refreshes Codex accounts whose last refresh is older than the interval", async () => {
    const now = Date.now();
    await insertAccount({ id: "idle", lastRefreshAt: now - 2 * DAY_MS });
    await insertAccount({
      id: "never-refreshed",
      lastRefreshAt: null,
      createdAt: now - 2 * DAY_MS,
    });
    await insertAccount({ id: "recent", lastRefreshAt: now - HOUR_MS });

    await refreshDueProviderAccounts(database, { now, intervalMs: DAY_MS });

    expect(refreshedTokens.sort()).toEqual([
      "idle-refresh",
      "never-refreshed-refresh",
    ]);
    expect(await findProviderAccountById(database, "idle")).toMatchObject({
      refreshToken: "idle-refresh-rotated",
      lastRefreshStatus: "success",
    });
    expect(await findProviderAccountById(database, "recent")).toMatchObject({
      refreshToken: "recent-refresh",
    });
  });

  test.each([
    ["a Claude account", { provider: "claude" as const }],
    [
      "a Codex account that needs reauthorization",
      { lastRefreshStatus: "reauthorize" },
    ],
  ])("never refreshes %s, even when due", async (_name, account) => {
    const now = Date.now();
    await insertAccount({
      id: "due",
      lastRefreshAt: now - 30 * DAY_MS,
      ...account,
    });

    await refreshDueProviderAccounts(database, { now, intervalMs: DAY_MS });

    expect(refreshedTokens).toEqual([]);
    expect(await findProviderAccountById(database, "due")).toMatchObject({
      accessToken: "due-access",
    });
  });

  test("does not refresh again an account another process refreshed after it was found due", async () => {
    const now = Date.now();
    await insertAccount({
      id: "raced",
      lastRefreshAt: now - HOUR_MS,
      lastRefreshStatus: "success",
    });

    await refreshProviderAccount(database, "raced", now, {
      force: true,
      ifRefreshedBefore: now - DAY_MS,
    });

    expect(refreshedTokens).toEqual([]);
  });
});
