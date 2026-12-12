import { createClient } from "@libsql/client";
import {
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { Hono } from "hono";

import type { Database } from "../../src/db";
import {
  type ApiKeyRecord,
  createApiKey,
  revokeApiKey,
  updateApiKey,
} from "../../src/db/repositories/api-keys";
import { findProviderAccountById } from "../../src/db/repositories/provider-accounts";
import {
  getRoutingSettings,
  patchRoutingSettings,
} from "../../src/db/repositories/routing-settings";
import * as schema from "../../src/db/schema";
import { bindingIdForSession } from "../../src/domain/providers/conversation-request";
import { bindingStoreFor } from "../../src/domain/routing/binding-store";
import { codexModelAccessFor } from "../../src/domain/routing/codex";
import { createAdminRoutingRoutes } from "../../src/http/routes/admin-routing";
import { createLimitsRoutes } from "../../src/http/routes/limits";

let database: Database;
let client: ReturnType<typeof createClient>;
const upstream = () =>
  spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Unexpected upstream request")
  );
let fetchSpy: ReturnType<typeof upstream>;

beforeEach(async () => {
  client = createClient({ url: ":memory:" });
  database = drizzle(client, { schema });
  fetchSpy = upstream();
  await migrate(database, { migrationsFolder: "./drizzle/migrations" });
  const now = Date.now();
  await database.insert(schema.providerAccounts).values(
    ["a", "b", "disabled", "expired", "rejected", "codex-a", "codex-b"].map(
      (id) => ({
        id,
        provider: id.startsWith("codex")
          ? ("codex" as const)
          : ("claude" as const),
        isPrimary: id === "a" || id === "codex-a",
        enabled: id !== "disabled",
        accessToken: "fake-credential",
        refreshToken: "fake-refresh",
        lastRefreshStatus: id === "rejected" ? "reauthorize" : null,
        expiresAt: id === "expired" ? now - 1 : now + 3_600_000,
        createdAt: now,
        updatedAt: now,
      })
    )
  );
});

afterEach(async () => {
  setSystemTime();
  await bindingStoreFor(database).shutdown();
  client.close();
  const calls = fetchSpy.mock.calls.length;
  fetchSpy.mockRestore();
  expect(calls).toBe(0);
});

const bind = async (
  apiKeyId: string,
  providerAccountId: string,
  provider: schema.Provider = "claude",
  session = "secret-session"
) => {
  const { binding } = await bindingStoreFor(database).create(
    {
      id: bindingIdForSession(apiKeyId, provider, session),
      apiKeyId,
      provider,
      providerAccountId,
      client: "opencode",
    },
    (account) => account
  );
  if (!binding) throw new Error("Expected binding");
  return binding;
};

const read = async (response: Response) => {
  const text = await response.text();
  expect(text).not.toMatch(
    /kleis_|kmd_|secret-session|fake-credential|fake-refresh/
  );
  return JSON.parse(text) as unknown;
};

const limits = (key: ApiKeyRecord) => {
  const app = new Hono();
  app.use("*", async (context, next) => {
    context.set("apiKey", key);
    await next();
  });
  return app.route("/", createLimitsRoutes(database));
};

test("limits estimate a session within the current key, model and pins without moving or touching", async () => {
  const key = await createApiKey(
    database,
    { modelScopes: ["anthropic/claude-test"] },
    Date.now()
  );
  const other = await createApiKey(database, {}, Date.now());
  await bind(key.id, "b");
  await bind(other.id, "a");
  await bind(other.id, "b", "claude", "other");
  const before = await database.select().from(schema.conversationBindings);
  const app = limits(key);
  const fresh = {
    accounts: [
      { id: "a", bound: 0, routed: true },
      { id: "b", bound: 1, routed: false },
    ],
  };
  for (const path of ["/", "/?session=unknown&model=claude-test"]) {
    expect(await read(await app.request(path))).toMatchObject(fresh);
  }
  const query = "/?session=secret-session&model=claude-test";
  expect(await read(await app.request(query))).toMatchObject({
    accounts: [
      { id: "a", bound: 0, routed: false },
      { id: "b", bound: 1, routed: true },
    ],
  });
  expect(
    (await app.request("/?session=secret-session&model=claude-other")).status
  ).toBe(403);
  await updateApiKey(database, key.id, { ...key, accountScopes: ["a"] });
  expect(await read(await app.request(query))).toMatchObject({
    accounts: [fresh.accounts[0]],
  });
  await bindingStoreFor(database).flush();
  expect(await database.select().from(schema.conversationBindings)).toEqual(
    before
  );
  expect(await database.select().from(schema.bindingMoves)).toEqual([]);
});

test("model evidence guides new Codex work but never implies a blocked history can move", async () => {
  const key = await createApiKey(database, {}, Date.now());
  await bind(key.id, "codex-a", "codex");
  const seat = await findProviderAccountById(database, "codex-b");
  if (!seat) throw new Error("Expected alternate account");
  codexModelAccessFor(database).recordSuccess(seat, "gpt-test");
  const app = limits(key);
  const query = "/?model=openai/gpt-test";
  expect(await read(await app.request(query))).toMatchObject({
    accounts: [
      { id: "codex-a", routed: false },
      { id: "codex-b", routed: true },
    ],
  });
  await updateApiKey(database, key.id, { ...key, accountScopes: ["codex-b"] });
  expect(
    await read(await app.request(`${query}&session=secret-session`))
  ).toMatchObject({ accounts: [{ id: "codex-b", routed: false, bound: 0 }] });
});

test("concurrent routing edits preserve unrelated switches and stay provider-scoped", async () => {
  const app = createAdminRoutingRoutes(database);
  const patch = (body: unknown) =>
    app.request("/settings/codex", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const before = await getRoutingSettings(database);
  const edits = await Promise.all([
    patch({ pooling: false }),
    patch({ forcePrimary: true }),
  ]);
  for (const response of edits) expect(response.status).toBe(200);
  const invalid = await patch({ pooling: true, provider: "claude" });
  expect(invalid.status).toBe(400);
  expect(await read(await app.request("/settings"))).toEqual({
    settings: {
      codex: { ...before.codex, pooling: false, forcePrimary: true },
      claude: before.claude,
    },
  });
});

test("routing keeps the last good switches through a failed reload and retries on demand", async () => {
  await database.insert(schema.routingSettings).values({
    provider: "claude",
    pooling: false,
    updatedAt: Date.now(),
  });
  const saved = await getRoutingSettings(database);
  await database.update(schema.routingSettings).set({ pooling: true });
  const app = createAdminRoutingRoutes(database).onError((_, c) =>
    c.body(null, 500)
  );
  const execute = spyOn(client, "execute").mockRejectedValue(
    new Error("offline")
  );
  try {
    setSystemTime(Date.now() + 60_000);
    expect(await getRoutingSettings(database)).toEqual(saved);
    expect(await getRoutingSettings(database)).toEqual(saved);
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await app.request("/settings/claude")).status).toBe(500);
  } finally {
    execute.mockRestore();
  }
  setSystemTime(Date.now() + 5_000);
  expect((await getRoutingSettings(database)).claude.pooling).toBe(true);
});

test("a successful edit survives a failed first read after invalidation", async () => {
  const before = await getRoutingSettings(database);
  const codex = await patchRoutingSettings(database, "codex", {
    forcePrimary: true,
  });
  const execute = spyOn(client, "execute").mockRejectedValueOnce(
    new Error("offline")
  );
  try {
    expect(await getRoutingSettings(database)).toEqual({ ...before, codex });
  } finally {
    execute.mockRestore();
  }
});

const setup = async (provider: schema.Provider = "claude") => {
  const key = await createApiKey(database, {}, Date.now());
  const binding = await bind(
    key.id,
    provider === "claude" ? "a" : "codex-a",
    provider
  );
  const app = createAdminRoutingRoutes(database);
  const move = (to: string) =>
    app.request(`/bindings/${binding.id}/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, expectedVersion: binding.version }),
    });
  const list = async () => read(await app.request("/"));
  return { key, binding, move, list };
};

test.each([
  ["codex", 200],
  ['"codex"', 200],
  ['["copilot", "codex"]', 200],
  ['["copilot"]', 403],
  ['["codex", null]', 403],
] as const)(
  "routing respects stored provider scope %s",
  async (providerScopeJson, status) => {
    const { key, list, move } = await setup();
    await database
      .update(schema.apiKeys)
      .set({ providerScopeJson })
      .where(eq(schema.apiKeys.id, key.id));
    const app = limits(key);
    expect((await app.request("/?model=gpt-test")).status).toBe(status);
    expect((await app.request("/?model=claude-test")).status).toBe(403);
    expect(await list()).toMatchObject({
      bindings: [{ targetAccountIds: [] }],
    });
    expect((await move("b")).status).toBe(400);
  }
);

test("only one manual move wins the listed version, including a repeat click", async () => {
  const { binding, move, list } = await setup();
  expect(await list()).toMatchObject({
    bindings: [
      { id: binding.id, version: binding.version, targetAccountIds: ["b"] },
    ],
  });
  const responses = await Promise.all([move("b"), move("b")]);
  expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect((await move("a")).status).toBe(409);
  expect(await list()).toMatchObject({
    bindings: [{ providerAccountId: "b", targetAccountIds: ["a"] }],
    moves: [
      {
        bindingId: binding.id,
        fromAccountId: "a",
        toAccountId: "b",
        cause: "manual",
      },
    ],
  });
});

test("moves enforce current credentials, pins and key permissions without refreshing", async () => {
  const { key, move, list } = await setup();
  for (const target of [
    "disabled",
    "expired",
    "rejected",
    "codex-b",
    "missing",
    "a",
  ]) {
    expect((await move(target)).status).toBe(400);
  }
  for (const restrictions of [
    { accountScopes: ["a"] },
    { accountScopes: ["disabled"] },
    { providerScopes: ["codex"] as schema.Provider[] },
    { modelScopes: ["openai/gpt-test"] },
    { expiresAt: Date.now() - 1 },
  ]) {
    await updateApiKey(database, key.id, { ...key, ...restrictions });
    expect((await move("b")).status).toBe(400);
  }
  await updateApiKey(database, key.id, key);
  await revokeApiKey(database, key.id, Date.now());
  expect((await move("b")).status).toBe(400);
  expect(await list()).toMatchObject({
    bindings: [{ targetAccountIds: [] }],
    moves: [],
  });
});

test("an admin cannot move a Codex conversation with unknown history", async () => {
  const { move, list } = await setup("codex");
  const response = await move("codex-b");
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: "codex_history_not_portable",
  });
  expect(await list()).toMatchObject({
    bindings: [{ providerAccountId: "codex-a", targetAccountIds: [] }],
    moves: [],
  });
});
