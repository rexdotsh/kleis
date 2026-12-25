import { createClient } from "@libsql/client";
import { expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { Hono } from "hono";

import {
  createApiKey,
  type CreateApiKeyInput,
} from "../../src/db/repositories/api-keys";
import {
  listProviderAccounts,
  setPrimaryProviderAccount,
  setProviderAccountsEnabled,
} from "../../src/db/repositories/provider-accounts";
import { upsertProviderAccountSnapshots } from "../../src/db/repositories/provider-account-snapshots";
import * as schema from "../../src/db/schema";
import { createAccountSnapshotStore } from "../../src/domain/providers/account-snapshot-store";
import {
  recordProviderAccountLiveLimits,
  restoreProviderAccountSnapshots,
  setAccountSnapshotStore,
} from "../../src/domain/providers/provider-account-tracking";
import { withLimitScopes } from "../../src/domain/providers/account-limits";
import { createLimitsRoutes } from "../../src/http/routes/limits";

test("a key reads cached limits of only the accounts it may route to", async () => {
  const client = createClient({ url: ":memory:" });
  const database = drizzle(client, { schema });
  const upstream = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Unexpected upstream request")
  );
  try {
    await migrate(database, { migrationsFolder: "./drizzle/migrations" });
    const now = Date.now();
    const resetAt = Math.floor(now / 1000) * 1000 + 60 * 60_000;
    for (const [id, provider, isPrimary] of [
      ["claude-primary", "claude", true],
      ["claude-other", "claude", false],
      ["codex-primary", "codex", true],
      ["codex-pinned", "codex", false],
    ] as const) {
      await database.insert(schema.providerAccounts).values({
        id,
        provider,
        label: `${id}-label`,
        isPrimary,
        accessToken: `secret-access-${id}`,
        refreshToken: `secret-refresh-${id}`,
        expiresAt: now + 60 * 60_000,
        createdAt: now,
        updatedAt: now,
      });
    }
    for (const account of await listProviderAccounts(database)) {
      recordProviderAccountLiveLimits(
        account,
        account.provider === "codex"
          ? {
              provider: "codex",
              primaryWindow: {
                usedPercent: 40,
                resetAt: Math.floor(resetAt / 1000),
                windowSeconds: 18_000,
              },
              secondaryWindow: null,
              credits: null,
              planType: null,
            }
          : {
              provider: "claude",
              windows: {
                five_hour: {
                  utilization: 40,
                  resetsAt: new Date(resetAt).toISOString(),
                },
              },
            }
      );
    }

    const read = async (input: CreateApiKeyInput) => {
      const apiKey = await createApiKey(database, input, now);
      const app = new Hono();
      app.use("*", async (context, next) => {
        context.set("apiKey", apiKey);
        await next();
      });
      app.route("/", createLimitsRoutes(database));
      const body = await (await app.request("/")).text();
      expect(body).not.toContain("secret-");
      return (JSON.parse(body) as { accounts: { id: string }[] }).accounts;
    };

    for (const { input, ids } of [
      { input: {}, ids: ["codex-primary", "claude-primary"] },
      { input: { providerScopes: ["claude"] }, ids: ["claude-primary"] },
      {
        input: { accountScopes: ["codex-pinned"] },
        ids: ["codex-pinned", "claude-primary"],
      },
    ] satisfies { input: CreateApiKeyInput; ids: string[] }[]) {
      const accounts = await read(input);
      expect(accounts.map((account) => account.id).sort()).toEqual(ids.sort());
      expect(accounts[0]).toMatchObject({
        label: `${accounts[0]?.id}-label`,
        windows: [{ label: "5h", usedPercent: 40, resetsAt: resetAt }],
      });
    }
    await Bun.sleep(0);
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    upstream.mockRestore();
    client.close();
  }
});

test("routed follows the account the key's next request would use", async () => {
  // libSQL transactions open new connections. Keep shared memory alive
  // until every connection in this test has finished.
  const anchor = createClient({ url: "file::memory:?cache=shared" });
  const client = createClient({ url: "file::memory:?cache=shared" });
  const database = drizzle(client, { schema });
  try {
    await migrate(database, { migrationsFolder: "./drizzle/migrations" });
    await database.delete(schema.providerAccounts);
    const now = Date.now();
    for (const [id, isPrimary] of [
      ["codex-a", true],
      ["codex-b", false],
    ] as const) {
      await database.insert(schema.providerAccounts).values({
        id,
        provider: "codex",
        isPrimary,
        accessToken: `access-${id}`,
        refreshToken: `refresh-${id}`,
        expiresAt: now + 60 * 60_000,
        createdAt: now,
        updatedAt: now,
      });
    }
    const pinned = await createApiKey(
      database,
      { providerScopes: ["codex"], accountScopes: ["codex-a", "codex-b"] },
      now
    );
    const unpinned = await createApiKey(
      database,
      { providerScopes: ["codex"] },
      now
    );
    const read = async (apiKey: typeof pinned) => {
      const app = new Hono();
      app.use("*", async (context, next) => {
        context.set("apiKey", apiKey);
        await next();
      });
      app.route("/", createLimitsRoutes(database));
      const { accounts } = (await (await app.request("/")).json()) as {
        accounts: { id: string; enabled: boolean; routed: boolean }[];
      };
      return accounts
        .map(({ id, enabled, routed }) => ({ id, enabled, routed }))
        .sort((left, right) => left.id.localeCompare(right.id));
    };

    expect(await read(pinned)).toEqual([
      { id: "codex-a", enabled: true, routed: true },
      { id: "codex-b", enabled: true, routed: false },
    ]);
    expect(await read(unpinned)).toEqual([
      { id: "codex-a", enabled: true, routed: true },
    ]);

    await setPrimaryProviderAccount(database, "codex-b", now);
    expect(await read(pinned)).toEqual([
      { id: "codex-a", enabled: true, routed: false },
      { id: "codex-b", enabled: true, routed: true },
    ]);
    expect(await read(unpinned)).toEqual([
      { id: "codex-b", enabled: true, routed: true },
    ]);

    await setProviderAccountsEnabled(database, "codex", false, now);
    expect(await read(pinned)).toEqual([
      { id: "codex-a", enabled: false, routed: false },
      { id: "codex-b", enabled: false, routed: false },
    ]);
    expect(await read(unpinned)).toEqual([]);
  } finally {
    client.close();
    anchor.close();
  }
});

test("each window says which models it limits", async () => {
  const client = createClient({ url: ":memory:" });
  const database = drizzle(client, { schema });
  const upstream = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Unexpected upstream request")
  );
  try {
    await migrate(database, { migrationsFolder: "./drizzle/migrations" });
    const now = Date.now();
    const resetsAt = new Date(now + 24 * 60 * 60_000).toISOString();
    const window = (utilization: number) => ({ utilization, resetsAt });
    const scoped = (scope: object) => ({
      kind: "weekly_scoped",
      percent: 100,
      resetsAt,
      ...scope,
    });
    await database.insert(schema.providerAccounts).values({
      id: "claude-team",
      provider: "claude",
      accountId: "claude-team-account",
      isPrimary: true,
      accessToken: "access",
      refreshToken: "refresh",
      expiresAt: now + 60 * 60_000,
      createdAt: now,
      updatedAt: now,
    });
    await upsertProviderAccountSnapshots(database, [
      {
        providerAccountId: "claude-team",
        accountIdentity: "claude-team-account",
        quota: {
          json: JSON.stringify({
            provider: "claude",
            subscription: {
              fiveHour: window(40),
              sevenDay: window(60),
              modelWindows: {
                seven_day_overage_included: window(100),
                seven_day_cowork: window(100),
              },
              limits: [
                scoped({ modelDisplayName: "Fable 5.1", modelId: null }),
                scoped({ modelDisplayName: null, surface: "Cowork" }),
              ],
            },
          }),
          fetchedAt: now,
          error: null,
          errorStatus: null,
        },
        updatedAt: now,
      },
    ]);
    await restoreProviderAccountSnapshots(
      database,
      createAccountSnapshotStore(database)
    );
    setAccountSnapshotStore(null);

    const apiKey = await createApiKey(database, {}, now);
    const app = new Hono();
    app.use("*", async (context, next) => {
      context.set("apiKey", apiKey);
      await next();
    });
    app.route("/", createLimitsRoutes(database));
    const { accounts } = (await (await app.request("/")).json()) as {
      accounts: { windows: { usedPercent: number; scope: unknown }[] }[];
    };
    expect(
      accounts[0]?.windows.map(({ usedPercent, scope }) => ({
        usedPercent,
        scope,
      }))
    ).toEqual([
      { usedPercent: 40, scope: { kind: "all" } },
      { usedPercent: 60, scope: { kind: "all" } },
      { usedPercent: 100, scope: { kind: "model", models: ["claude-fable"] } },
      { usedPercent: 100, scope: { kind: "unknown" } },
      {
        usedPercent: 100,
        scope: { kind: "model", models: ["claude-fable-5-1"] },
      },
      { usedPercent: 100, scope: { kind: "unknown" } },
    ]);
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    upstream.mockRestore();
    setAccountSnapshotStore(null);
    client.close();
  }
});

test("the admin gets the same scopes on the provider's own windows", () => {
  const window = { utilization: 100 };
  const scoped = (modelDisplayName: string | null) => ({
    kind: "weekly_scoped",
    percent: 100,
    modelDisplayName,
    modelId: null,
  });
  const quota = withLimitScopes({
    data: {
      provider: "claude",
      subscription: {
        modelWindows: {
          seven_day_overage_included: window,
          seven_day_cowork: window,
          seven_day_opus: null,
        },
        limits: [scoped("Sonnet 4.6"), scoped(null)],
      },
    },
  } as unknown as Parameters<typeof withLimitScopes>[0]);
  expect(quota?.data).toMatchObject({
    subscription: {
      modelWindows: {
        seven_day_overage_included: {
          utilization: 100,
          scope: { kind: "model", models: ["claude-fable"] },
        },
        seven_day_cowork: { scope: { kind: "unknown" } },
        seven_day_opus: null,
      },
      limits: [
        { scope: { kind: "model", models: ["claude-sonnet-4-6"] } },
        { scope: { kind: "unknown" } },
      ],
    },
  });
});
