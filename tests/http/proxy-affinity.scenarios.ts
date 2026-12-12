import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { createClient } from "@libsql/client";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/libsql/migrator";
import { Hono } from "hono";
import { invalidateLookupCaches } from "../../src/db/lookup-cache";
import { patchRoutingSettings } from "../../src/db/repositories/routing-settings";
import { createAccountSnapshotStore } from "../../src/domain/providers/account-snapshot-store";
import { bindingIdForSession } from "../../src/domain/providers/conversation-request";
import {
  restoreProviderAccountSnapshots,
  setAccountSnapshotStore,
} from "../../src/domain/providers/provider-account-tracking";
import {
  bindingStoreFor,
  createBindingStore,
} from "../../src/domain/routing/binding-store";
import { createLimitsRoutes } from "../../src/http/routes/limits";
import { namespaceCodexKey } from "../../src/providers/proxies/codex-proxy";

if (
  process.env.TURSO_CONNECTION_URL !== ":memory:" ||
  process.env.TURSO_AUTH_TOKEN
) {
  throw new Error("Affinity scenarios require an in-memory database");
}
// A primary change runs in a transaction on a new libSQL connection.
process.env.TURSO_CONNECTION_URL = "file::memory:?cache=shared";
const anchor = createClient({ url: process.env.TURSO_CONNECTION_URL });
afterAll(() => anchor.close());
const { db } = await import("../../src/db");
const {
  providerAccounts,
  conversationBindings,
  bindingMoves,
  requestUsageBuckets,
  routingSettings,
} = await import("../../src/db/schema");
const {
  createApiKey,
  deleteRevokedApiKey,
  findActiveApiKeyByValue,
  listApiKeys,
  revokeApiKey,
  updateApiKey,
} = await import("../../src/db/repositories/api-keys");
const {
  deleteProviderAccount,
  findProviderAccountById,
  setPrimaryProviderAccount,
  setProviderAccountsEnabled,
  markProviderAccountNeedsReauthorization,
} = await import("../../src/db/repositories/provider-accounts");
const { adminAccountsRoutes } =
  await import("../../src/http/routes/admin-accounts");
const { requireProxyApiKey } =
  await import("../../src/http/middleware/api-key-auth");
const { adminKeysRoutes } = await import("../../src/http/routes/admin-keys");
const { proxyRoutes, flushProxyUsage } =
  await import("../../src/http/routes/proxy");
await migrate(db, { migrationsFolder: "./drizzle/migrations" });
const app = new Hono()
  .use("*", requireProxyApiKey)
  .route("/", proxyRoutes)
  .route("/api/limits", createLimitsRoutes(db));
const store = bindingStoreFor(db);
let key: Awaited<ReturnType<typeof createApiKey>>;
const calls: string[] = [];
const message = () =>
  Response.json({ type: "message", usage: { input_tokens: 6000 } });
const limits =
  (name: string, utilization = "0.99") =>
  () =>
    Response.json(
      { type: "message" },
      {
        headers: {
          [`anthropic-ratelimit-unified-${name}-utilization`]: utilization,
        },
      }
    );
let respond: (init: RequestInit) => Response | Promise<Response>;
globalThis.fetch = (async (_url, init) => {
  calls.push(
    new Headers(init?.headers).get("authorization")?.slice(7) ?? "missing"
  );
  return respond(init ?? {});
}) as typeof fetch;
const advance = (minutes: number) =>
  setSystemTime(new Date(Date.now() + minutes * 60_000));

const addSeat = (id: string, now = Date.now()) =>
  db.insert(providerAccounts).values({
    id,
    provider: id === "c" || id === "d" ? "codex" : "claude",
    isPrimary: id === "a" || id === "c",
    enabled: id !== "off",
    accessToken: id,
    accountId: `${id}-${now}`,
    createdAt: now,
    updatedAt: now,
    expiresAt: now + 24 * 3_600_000,
  });

afterEach(async () => {
  await flushProxyUsage();
  await store.flush();
  for (const { id } of await listApiKeys(db)) {
    await revokeApiKey(db, id, Date.now());
    await deleteRevokedApiKey(db, id);
  }
});

beforeEach(async () => {
  await db.delete(bindingMoves);
  await db.delete(providerAccounts);
  await db.delete(routingSettings);
  // Expire the previous scenario's burst and give each seat a new quota identity.
  advance(31);
  const now = Date.now();
  for (const id of ["a", "b", "c", "d", "off"]) await addSeat(id, now);
  key = await createApiKey(db, {}, now);
  calls.length = 0;
  respond = message;
});

const pin = (...accountScopes: string[]) =>
  updateApiKey(db, key.id, { ...key, accountScopes });
const setPooling = async (id: string, pooled: boolean) => {
  const response = await adminAccountsRoutes.request(`/${id}/pooling`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pooled }),
  });
  expect(await response.json()).toMatchObject({ account: { id, pooled } });
};
const routed = async (session: string, model = "claude-sonnet") => {
  const response = await app.request(
    `/api/limits?session=${session}&model=${model}`,
    {
      headers: { authorization: `Bearer ${key.key}` },
    }
  );
  const { accounts } = (await response.json()) as {
    accounts: { id: string; routed: boolean }[];
  };
  return accounts.find((account) => account.routed)?.id;
};
const post = (path: string, headers: Record<string, string>, body: object) =>
  app.request(path, {
    method: "POST",
    headers: { authorization: `Bearer ${key.key}`, ...headers },
    body: JSON.stringify(body),
  });
const send = async (...args: Parameters<typeof post>) => {
  const response = await post(...args);
  await response.text();
  return response.status;
};
const mainTurn = {
  model: "claude-sonnet",
  system: "instructions",
  tools: [{ name: "lookup", input_schema: { type: "object" } }],
  messages: [{ role: "user", content: "hello" }],
};
const claude = (session = "thread", headers = {}, body = {}) =>
  send(
    "/anthropic/v1/messages",
    {
      "x-claude-code-session-id": session,
      "x-claude-code-request-class": "main",
      ...headers,
    },
    { ...mainTurn, ...body }
  );
const codex = (session: string, body = {}, headers = {}) =>
  send(
    "/openai/v1/responses",
    {
      "x-opencode-session-id": session,
      ...headers,
    },
    { model: "openai/staged", input: "hello", ...body }
  );
const stream = (...events: object[]) =>
  new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } }
  );

test("a primary switch keeps the warm thread and its explicit fork; fresh agents start on the new primary", async () => {
  await claude();
  await setPrimaryProviderAccount(db, "b", Date.now());
  await claude();
  await claude("thread", {
    "x-claude-code-agent-id": "fork",
    "x-claude-code-agent-type": "fork",
  });
  await claude("thread", { "x-claude-code-agent-id": "child" });
  await claude("fresh");
  expect(calls).toEqual(["a", "a", "a", "b", "b"]);
  await flushProxyUsage();
  const counts = await db.select().from(requestUsageBuckets);
  expect(counts).toContainEqual(
    expect.objectContaining({
      providerAccountId: "a",
      requestCount: 3,
      inputTokens: 18000,
    })
  );
  expect(counts).toContainEqual(
    expect.objectContaining({
      providerAccountId: "b",
      requestCount: 2,
      inputTokens: 12000,
    })
  );
});

test("warm turns use the in-memory binding and candidate pool without waiting for database reads or touches", async () => {
  await pin("a");
  await claude();
  setSystemTime(new Date(Date.now() + 100));
  const execute = spyOn(db.$client, "execute");
  const batch = spyOn(db.$client, "batch");
  try {
    expect(await claude()).toBe(200);
    expect(execute).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  } finally {
    execute.mockRestore();
    batch.mockRestore();
  }
  await store.flush();
  expect(await db.select().from(conversationBindings)).toMatchObject([
    { lastMainAt: Date.now(), contextTokens: 6000 },
  ]);
});

test("a cold process and subsequent warm turns keep the durable owner after a primary change", async () => {
  const previous = createBindingStore(db);
  await previous.create(
    {
      id: bindingIdForSession(key.id, "claude", "thread"),
      apiKeyId: key.id,
      provider: "claude",
      providerAccountId: "a",
      client: "claude-code",
    },
    (id) => id
  );
  await previous.shutdown();
  await setPrimaryProviderAccount(db, "b", Date.now());
  await claude();
  advance(0.1);
  await claude();
  expect(calls).toEqual(["a", "a"]);
});

test("an admin key pinned to two Claude accounts spreads new conversations across both", async () => {
  const accountScopes = [crypto.randomUUID(), crypto.randomUUID()];
  for (const id of accountScopes) await addSeat(id);
  const response = await adminKeysRoutes.request("/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerScopes: ["claude"], accountScopes }),
  });
  expect(response.status).toBe(201);
  key = ((await response.json()) as { key: typeof key }).key;

  expect(await claude("first")).toBe(200);
  const next = await routed("second");
  expect(await claude("second")).toBe(200);
  expect(calls[1]).toBe(next);
  expect(calls.toSorted()).toEqual(accountScopes.toSorted());
});

test("a missing pin blocks every provider without a lookup per session until repaired", async () => {
  await pin("b", "c");
  // Another process deletes an account while this process has the old key.
  await findActiveApiKeyByValue(db, key.key, Date.now());
  await db.delete(providerAccounts).where(eq(providerAccounts.id, "b"));
  const response = await post(
    "/anthropic/v1/messages",
    { "x-claude-code-session-id": "missing" },
    mainTurn
  );
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({
    error: { type: "account_scope_missing" },
  });
  const execute = spyOn(db.$client, "execute");
  try {
    expect(await codex("another")).toBe(403);
    expect(execute).not.toHaveBeenCalled();
  } finally {
    execute.mockRestore();
  }
  await pin("c");
  expect(await claude()).toBe(200);
  expect(calls).toEqual(["a"]);
});

test.each(["api_keys", "provider_accounts"])(
  "persistent %s churn stops routing before an unstable credential is sent",
  async (table) => {
    const client = db.$client;
    const execute = client.execute.bind(client);
    let changes = 10;
    client.execute = (async (
      statement: Parameters<typeof client.execute>[0]
    ) => {
      const result = await execute(statement);
      const sql = typeof statement === "string" ? statement : statement.sql;
      if (sql.includes(`from "${table}"`) && changes-- > 0)
        invalidateLookupCaches();
      return result;
    }) as typeof client.execute;
    try {
      const response = await post("/anthropic/v1/messages", {}, mainTurn);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        error: { type: "routing_changed" },
      });
      expect(calls).toEqual([]);
    } finally {
      client.execute = execute;
    }
  }
);

const holdCreate = () => {
  const batch = db.$client.batch.bind(db.$client);
  const start = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  db.$client.batch = async (...args) => {
    db.$client.batch = batch;
    start.resolve(undefined);
    await resume.promise;
    return batch(...args);
  };
  return { started: start.promise, release: () => resume.resolve(undefined) };
};

test("requests and estimates skip exploration without waiting for snapshot restoration", async () => {
  respond = limits("5h", "0.2");
  await claude("");
  respond = message;
  const gate = holdCreate();
  const restore = restoreProviderAccountSnapshots(
    db,
    createAccountSnapshotStore(db)
  );
  await gate.started;
  try {
    await claude("during");
    expect(calls).toEqual(["a", "a"]);
    expect(await routed("next")).toBe("a");
  } finally {
    gate.release();
    await restore;
    setAccountSnapshotStore(null);
  }
  expect(await routed("next")).toBe("b");
  await claude("next");
  expect(calls).toEqual(["a", "a", "b"]);
});

test("a pin edit during concurrent binding creation wins before either request is forwarded", async () => {
  const gate = holdCreate();
  const pending = Promise.all([claude(), claude()]);
  await gate.started;
  await pin("b");
  gate.release();
  expect(await pending).toEqual([200, 200]);
  expect(calls).toEqual(["b", "b"]);
  expect(await db.select().from(conversationBindings)).toMatchObject([
    { providerAccountId: "b" },
  ]);
  await pin();
  expect(await routed("new")).toBe("a");
});

test("a Claude opt-out during creation serves the first turn unbound on the remaining seat", async () => {
  const gate = holdCreate();
  const first = claude("thread");
  await gate.started;
  try {
    await setPooling("a", false);
  } finally {
    gate.release();
  }
  expect(await first).toBe(200);
  expect(calls).toEqual(["b"]);
  expect(await db.select().from(conversationBindings)).toEqual([]);
});

test("a Codex opt-out during creation never sends an unbound first turn", async () => {
  const gate = holdCreate();
  const first = codex("thread");
  await gate.started;
  try {
    await setPooling("c", false);
  } finally {
    gate.release();
  }
  expect(await first).toBe(503);
  expect(await codex("thread")).toBe(200);
  await codex("thread", { previous_response_id: "old" });
  expect(calls).toEqual(["d", "d"]);
});

test("overlapping first turns reserve one seat per conversation; estimates observe without consuming", async () => {
  const gate = holdCreate();
  const first = Promise.all([claude(), claude()]);
  await gate.started;
  try {
    expect(await routed("second")).toBe("b");
    expect(await routed("second")).toBe("b");
    await claude("second");
  } finally {
    gate.release();
  }
  await first;
  await claude("third");
  expect(calls).toEqual(["b", "a", "a", "a"]);
});

test("pre-existing and headerless Claude histories use the legacy seat while new sessions spread", async () => {
  await claude("fresh");
  const turn = { role: "user", content: "hello" };
  await claude(
    "legacy",
    {},
    { messages: [turn, { role: "assistant", content: "reply" }, turn] }
  );
  await claude("");
  await claude("next");
  expect(calls).toEqual(["a", "a", "a", "b"]);
  expect(await db.select().from(conversationBindings)).toHaveLength(3);
});

test("Smart keeps healthy idle conversations and moves at a cheap point only after leaving the best tier", async () => {
  await claude();
  await setPrimaryProviderAccount(db, "b", Date.now());
  advance(61);
  expect(await routed("thread")).toBe("a");
  respond = limits("5h", "0.98");
  await claude();
  respond = message;
  await claude();
  advance(61);
  expect(await routed("thread")).toBe("b");
  await claude();
  expect(calls).toEqual(["a", "a", "a", "b"]);
});

test("force primary overrides an exhausted model window within the key's scope", async () => {
  respond = limits("7d_oi", "1");
  await claude();
  respond = message;
  expect(await routed("next")).toBe("b");
  await patchRoutingSettings(db, "claude", { pooling: false });
  expect(await routed("next")).toBe("a");
  await patchRoutingSettings(db, "claude", {
    pooling: true,
    forcePrimary: true,
  });
  expect(await routed("next")).toBe("a");
  await claude("next");
  await pin("a", "b");
  expect(await routed("scoped", "claude-fable")).toBe("a");
  await claude("scoped", {}, { model: "anthropic/claude-fable" });
  await pin("b", "off");
  expect(await routed("pinned")).toBe("b");
  await claude("pinned");
  expect(calls).toEqual(["a", "a", "a", "b"]);
});

test("a primary change during an idle move serves the source until the winner commits", async () => {
  await patchRoutingSettings(db, "claude", { pooling: false });
  await claude();
  await store.flush();
  await setPrimaryProviderAccount(db, "b", Date.now());
  advance(61);
  const gate = holdCreate();
  const moving = claude();
  await gate.started;
  try {
    await setPrimaryProviderAccount(db, "a", Date.now());
    await claude();
    expect(calls).toEqual(["a", "a"]);
  } finally {
    gate.release();
  }
  await moving;
  await claude();
  expect(calls).toEqual(["a", "a", "b", "b"]);
  expect(await db.select().from(bindingMoves)).toMatchObject([
    { cause: "idle", fromAccountId: "a", toAccountId: "b" },
  ]);
});

test("force primary still spreads across pins when the primary is out of scope", async () => {
  await setProviderAccountsEnabled(db, "claude", true, Date.now());
  await pin("b", "off");
  await patchRoutingSettings(db, "claude", { forcePrimary: true });
  await claude("first");
  expect(await routed("second")).toBe("off");
  await claude("second");
  expect(calls).toEqual(["b", "off"]);
});

test.each(["disabled", "rejected"])(
  "an unpinned %s primary only spills with pooling on",
  async (reason) => {
    const disabled = reason === "disabled";
    if (disabled) await setPrimaryProviderAccount(db, "off", Date.now());
    else
      await markProviderAccountNeedsReauthorization(db, "a", "a", Date.now());
    await patchRoutingSettings(db, "claude", { forcePrimary: true });
    const alternate = disabled ? "a" : "b";
    expect(await routed("bound")).toBe(alternate);
    await claude("bound");
    await patchRoutingSettings(db, "claude", { pooling: false });
    expect(await routed("fresh")).toBeUndefined();
    expect(await claude("fresh")).toBe(disabled ? 400 : 502);
    await claude("bound");
    expect(calls).toEqual([alternate, alternate]);
  }
);

test("a hard override applies to a title, but disabled and rejected pins cannot escape to another seat", async () => {
  await claude();
  await pin("b", "off", "c");
  await claude("thread", { "x-claude-code-request-class": "title" });
  await markProviderAccountNeedsReauthorization(db, "b", "b", Date.now());
  expect(await claude()).toBe(502);
  await pin("off", "c");
  expect(await claude()).toBe(403);
  expect(await codex("other-provider")).toBe(200);
  expect(calls).toEqual(["a", "b", "c"]);
  expect(await db.select().from(bindingMoves)).toMatchObject([
    { cause: "hard_override", toAccountId: "b" },
  ]);
});

test("a rejected Claude sign-in forces the next bound turn onto an eligible account", async () => {
  await claude();
  await markProviderAccountNeedsReauthorization(db, "a", "a", Date.now());
  expect(await claude()).toBe(200);
  expect(calls).toEqual(["a", "b"]);
});

test("only a matching tool-bearing main turn can spend the idle opportunity", async () => {
  await patchRoutingSettings(db, "claude", { pooling: false });
  const turn = (body = {}, headers = {}) =>
    send(
      "/anthropic/v1/messages",
      { "x-claude-code-session-id": "s", ...headers },
      { ...mainTurn, ...body }
    );
  await turn();
  await setPrimaryProviderAccount(db, "b", Date.now());
  advance(61);
  await turn({}, { "x-claude-code-request-class": "title" });
  await turn({ tools: [] });
  respond = () =>
    Response.json({ type: "message", usage: { input_tokens: 100 } });
  await turn({ system: "title" });
  await turn();
  expect(calls).toEqual(["a", "a", "a", "a", "b"]);
  expect(await db.select().from(bindingMoves)).toMatchObject([
    { cause: "idle", contextTokens: 6000 },
  ]);
});

test.each(["json", "sse"])(
  "only a matching post-compaction main uses the %s marker",
  async (transport) => {
    await patchRoutingSettings(db, "claude", { forcePrimary: true });
    const block = { type: "compaction", content: "summary" };
    const usage = {
      iterations: [
        { type: "compaction", input_tokens: 50000 },
        { type: "message", input_tokens: 500, cache_read_input_tokens: 1000 },
      ],
    };
    respond = () =>
      transport === "json"
        ? Response.json({ type: "message", content: [block], usage })
        : stream(
            { type: "message_start", message: { usage } },
            { type: "content_block_start", index: 0, content_block: block },
            { type: "content_block_stop", index: 0 },
            { type: "message_stop" }
          );
    await claude();
    await store.flush();
    expect(await db.select().from(conversationBindings)).toMatchObject([
      { contextTokens: 1500, cachedTokens: 1000 },
    ]);
    await setPrimaryProviderAccount(db, "b", Date.now());
    advance(11);
    respond = message;
    const replay = (content = block.content) => ({
      messages: [{ role: "assistant", content: [{ ...block, content }] }],
    });
    await claude(
      "thread",
      { "x-claude-code-request-class": "title" },
      replay()
    );
    await claude(
      "thread",
      { "x-claude-code-context-compacted": "manual" },
      replay("other")
    );
    await claude("thread", {}, replay());
    await setPrimaryProviderAccount(db, "a", Date.now());
    advance(11);
    await claude("thread", {}, replay());
    expect(calls).toEqual(["a", "a", "a", "b", "b"]);
  }
);

test("a compaction header alone cannot move a warm thread; idle handoffs respect scoped capacity", async () => {
  const hint = { "x-claude-code-context-compacted": "manual" };
  respond = limits("5h");
  await claude();
  await setPrimaryProviderAccount(db, "b", Date.now());
  advance(11);
  await claude("thread", hint);
  respond = limits("7d_oi");
  await claude("another");
  advance(61);
  await claude("thread", {}, { model: "claude-fable" });
  advance(61);
  await claude();
  expect(calls).toEqual(["a", "a", "b", "a", "b"]);
});

test("a successful matching turn during dwell consumes the marker even without a move", async () => {
  await patchRoutingSettings(db, "claude", { forcePrimary: true });
  const block = { type: "compaction", content: "summary" };
  respond = () =>
    Response.json({
      type: "message",
      content: [block],
      usage: { iterations: [{ type: "compaction", input_tokens: 8000 }] },
    });
  await claude();
  await setPrimaryProviderAccount(db, "b", Date.now());
  respond = message;
  const replay = { messages: [{ role: "assistant", content: [block] }] };
  advance(1);
  await claude("thread", {}, replay);
  advance(10);
  await claude("thread", {}, replay);
  expect(calls).toEqual(["a", "a", "a"]);
});

test("a Codex continuation stays on its owner, even when a child shares its cache key, and fails closed after repinning", async () => {
  const seen: string[] = [];
  respond = (init) => {
    seen.push(new Headers(init.headers).get("session-id") ?? "");
    return Response.json({ status: "completed" });
  };
  const shared = { "x-session-affinity": "parent" };
  const history = {
    input: [{ type: "reasoning", encrypted_content: "opaque" }],
  };
  await codex("parent", {}, shared);
  await setPrimaryProviderAccount(db, "d", Date.now());
  advance(61);
  await codex("child", { model: "other" }, shared);
  await codex("parent", history, shared);
  await pin("d");
  expect(await codex("parent", history, shared)).toBe(409);
  expect(calls).toEqual(["c", "d", "c"]);
  expect(seen).toEqual(
    await Promise.all(
      calls.map((id) => namespaceCodexKey(`${key.id}:${id}`, "parent"))
    )
  );
});

test("a failed binding flush makes cold Codex history retryable while known owners keep serving", async () => {
  const history = { previous_response_id: "old" };
  await codex("warm");
  advance(1);
  await codex("warm", history);
  const batch = spyOn(db.$client, "batch").mockRejectedValueOnce(
    new Error("unavailable")
  );
  try {
    await store.flush();
  } finally {
    batch.mockRestore();
  }
  const response = await post(
    "/openai/v1/responses",
    { "x-opencode-session-id": "cold" },
    { model: "openai/staged", ...history }
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: { type: "routing_changed" },
  });
  expect(
    await headerlessCodex(sealed, { "x-opencode-parent-session-id": "cold" })
  ).toBe(503);
  expect(await codex("warm", history)).toBe(200);
  expect(calls).toEqual(["c", "c", "c"]);
});

test("a plaintext side call cannot reassign a deleted owner's sealed history", async () => {
  const history = { previous_response_id: "old" };
  await codex("thread", history);
  await deleteProviderAccount(db, "c");
  expect(await findProviderAccountById(db, "c")).toBeNull();
  await codex("thread", { input: "write a title" });
  expect(await codex("thread", history)).toBe(409);
  expect(await codex("fresh")).toBe(200);
  expect(calls).toEqual(["c", "d"]);
});

test("a copied Codex checkpoint follows its known parent and cannot escape a repin", async () => {
  await pin("d");
  await codex("parent");
  await pin();
  await setPooling("d", false);
  await patchRoutingSettings(db, "codex", { forcePrimary: true });
  const history = {
    input: [{ type: "compaction", encrypted_content: "opaque" }],
  };
  const parent = { "x-opencode-parent-session-id": "parent" };
  await codex("copy", history, parent);
  await pin("c");
  expect(await codex("fork", history, parent)).toBe(409);
  expect(calls).toEqual(["d", "d"]);
});

test("an excluded legacy Codex owner keeps sealed history while portable work uses the pool", async () => {
  await setPooling("c", false);
  await codex("legacy", { previous_response_id: "old" });
  expect(await routed("legacy", "openai/staged")).toBe("c");
  await codex("fresh");
  expect(calls).toEqual(["c", "d"]);
});

test("a proven staged model beats exploration until exhausted, without claiming access to another model", async () => {
  await pin("d");
  const completed = (used: string) => () =>
    Response.json(
      { status: "completed" },
      {
        headers: {
          "x-codex-secondary-used-percent": used,
          "x-codex-secondary-window-minutes": "10080",
        },
      }
    );
  respond = completed("91");
  await codex("learn");
  await pin();
  expect(await routed("other", "openai/other")).toBe("c");
  expect(await routed("new", "openai/staged")).toBe("d");
  respond = completed("100");
  await codex("new");
  await codex("fresh");
  expect(calls).toEqual(["d", "d", "c"]);
});

const denial = () =>
  Response.json(
    {
      detail:
        "The 'staged' model is not supported when using Codex with a ChatGPT account.",
    },
    { status: 400 }
  );
test("a failed stream does not establish model access; a completed JSON response does", async () => {
  await pin("d");
  respond = () =>
    stream({
      type: "response.failed",
      response: { status: "failed", usage: { input_tokens: 200 } },
    });
  await codex("failed");
  await pin();
  respond = () => Response.json({ status: "incomplete" });
  await codex("unknown");
  await pin("d");
  respond = () => Response.json({ status: "completed" });
  await codex("completed");
  await pin();
  await codex("new");
  expect(calls).toEqual(["d", "c", "d", "d"]);
});
test("a portable denied first turn can be retried by the client; model evidence never moves legacy history", async () => {
  respond = () => Response.json({ status: "completed" });
  await codex("ordinary", { model: "existing" });
  respond = denial;
  expect(await codex("first")).toBe(400);
  expect(calls).toEqual(["c", "c"]);
  respond = () =>
    stream({ type: "response.completed", response: { status: "completed" } });
  await codex("first");
  advance(21);
  await codex("new");
  await codex("legacy", { previous_response_id: "old" });
  await codex("different-model", { model: "not-staged" });
  expect(calls).toEqual(["c", "c", "d", "d", "c", "c"]);
});

test("a concurrent first turn prevents a model denial from displacing the owner", async () => {
  const started = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<Response>();
  respond = () => {
    started.resolve(undefined);
    return gate.promise;
  };
  const first = codex("shared");
  await started.promise;
  respond = message;
  await codex("shared", { model: "other" });
  gate.resolve(denial());
  expect(await first).toBe(400);
  expect(await codex("shared")).toBe(400);
  expect(calls).toEqual(["c", "c"]);
});

const opening = { role: "user", content: "hello" };
const reply = { role: "assistant", content: "hi" };
const next = { role: "user", content: "next" };
const pi = (messages: object[], model = "claude-sonnet") =>
  send("/anthropic/v1/messages", { "user-agent": "pi/1" }, { model, messages });

test("pi keeps its account as the cache breakpoint moves, but a rewritten history with the same tail starts fresh", async () => {
  await pi([
    {
      role: "user",
      content: [
        { type: "text", text: "hello", cache_control: { type: "ephemeral" } },
      ],
    },
  ]);
  expect(await db.select().from(conversationBindings)).toHaveLength(0);
  await setPrimaryProviderAccount(db, "b", Date.now());
  await pi([opening, reply, next]);
  const summary = { role: "user", content: "summary" };
  await pi([summary, reply, next, reply, next]);
  await pi([opening, reply, next, reply, next]);
  expect(calls).toEqual(["a", "a", "b", "a"]);
});

test("identical openings have no unique owner until their histories diverge", async () => {
  await pi([opening]);
  await setPrimaryProviderAccount(db, "b", Date.now());
  await pi([opening]);
  const left = [opening, reply, next];
  const right = [opening, { ...reply, content: "other" }, next];
  await pi(left);
  await setPrimaryProviderAccount(db, "a", Date.now());
  await pi(right);
  await pi([...left, reply, next]);
  await setPrimaryProviderAccount(db, "b", Date.now());
  await pi([...right, reply, next]);
  expect(calls).toEqual(["a", "b", "b", "a", "b", "a"]);
  expect(await db.select().from(conversationBindings)).toHaveLength(2);
});

test("a matching history cannot cross an explicit session, model or API key", async () => {
  await pi([opening]);
  await setPrimaryProviderAccount(db, "b", Date.now());
  const messages = [opening, reply, next];
  await claude("explicit", {}, { messages });
  await pi(messages, "claude-opus");
  await pi(messages);
  key = await createApiKey(db, {}, Date.now());
  await pi([...messages, reply, next]);
  expect(calls).toEqual(["a", "b", "b", "a", "b"]);
});

const headerlessCodex = (input: object[], headers = {}) =>
  send("/openai/v1/responses", headers, { model: "staged", input });
const sealed = [
  opening,
  { type: "reasoning", encrypted_content: "opaque" },
  next,
];

test("a sessionless Codex opening binds only when its history continues, on the account that served it", async () => {
  await headerlessCodex([opening]);
  expect(await db.select().from(conversationBindings)).toHaveLength(0);
  await setPrimaryProviderAccount(db, "d", Date.now());
  expect(await headerlessCodex(sealed)).toBe(200);
  expect(calls).toEqual(["c", "c"]);
  expect(await db.select().from(conversationBindings)).toMatchObject([
    { providerAccountId: "c" },
  ]);
});

test("losing the opening account during a deferred insert cannot send seals to the new primary", async () => {
  await headerlessCodex([opening]);
  await setPrimaryProviderAccount(db, "d", Date.now());
  const gate = holdCreate();
  const pending = headerlessCodex(sealed);
  await gate.started;
  try {
    await deleteProviderAccount(db, "c");
  } finally {
    gate.release();
  }
  expect(await pending).toBe(409);
  expect(calls).toEqual(["c"]);
});

test("a headerless Codex history cannot claim model access or move sealed items after a pin edit", async () => {
  await pin("d");
  respond = () => Response.json({ status: "completed" });
  await codex("supported");
  await pin();
  await headerlessCodex([opening]);
  await pin("d");
  expect(await headerlessCodex(sealed)).toBe(409);
  expect(await headerlessCodex(sealed)).toBe(409);
  expect(calls).toEqual(["d", "c"]);
});

test("after identical Codex openings only a self-contained continuation can proceed", async () => {
  await headerlessCodex([opening]);
  await setPrimaryProviderAccount(db, "d", Date.now());
  await headerlessCodex([opening]);
  expect(await headerlessCodex(sealed)).toBe(409);
  for (const item of [
    { type: "item_reference", id: "remote" },
    { type: "unknown" },
  ])
    expect(await headerlessCodex([opening, item, next])).toBe(409);
  expect(
    await headerlessCodex([opening, next], { "x-codex-turn-state": "opaque" })
  ).toBe(409);
  expect(await headerlessCodex([opening, next])).toBe(200);
  expect(calls).toEqual(["c", "d", "d"]);
});

test("a denied ambiguous Codex turn cannot retry on another account", async () => {
  await headerlessCodex([opening]);
  await headerlessCodex([opening]);
  respond = denial;
  expect(await headerlessCodex([opening, next])).toBe(400);
  expect(await headerlessCodex([opening, next])).toBe(400);
  expect(calls).toEqual(["c", "c", "c"]);
});

const refusal = (seconds: number | null, claim = "five_hour", extra = {}) =>
  Response.json(
    { error: { type: "rate_limit_error" } },
    {
      status: 429,
      headers: {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-representative-claim": claim,
        ...(seconds && {
          "anthropic-ratelimit-unified-reset": String(
            Date.now() / 1000 + seconds
          ),
        }),
        ...extra,
      },
    }
  );

const anonymous = (headers = {}, model = "claude-sonnet") =>
  post("/anthropic/v1/messages", headers, { model });

test("a full meter still allows paid usage on the owner and on a failover target", async () => {
  respond = limits("5h", "1");
  await claude();
  await pin("b");
  respond = limits("5h", "0.99");
  await anonymous();
  await pin();
  advance(1);
  expect(await routed("fresh")).toBe("b");
  expect(await routed("thread")).toBe("a");
  respond = limits("5h", "1");
  expect(await claude()).toBe(200);
  await pin("b");
  await anonymous();
  await pin();
  respond = () => (calls.at(-1) === "a" ? refusal(3600) : message());
  expect(await claude()).toBe(200);
  expect(calls).toEqual(["a", "b", "a", "b", "a", "b"]);
});

test("a fresh exploration refused on its first turn keeps the successful alternate after reset", async () => {
  respond = limits("5h", "0.2");
  await anonymous();
  expect(await routed("thread")).toBe("b");
  respond = () => (calls.at(-1) === "b" ? refusal(60) : message());
  expect(await claude()).toBe(200);
  expect(await db.select().from(bindingMoves)).toMatchObject([
    { fromAccountId: "b", toAccountId: "a", cause: "failover" },
  ]);
  advance(2);
  expect(await routed("thread")).toBe("a");
  await claude();
  expect(calls).toEqual(["a", "b", "a", "a"]);
});

test("a sessionless opening that fails over binds to the successful account on continuation", async () => {
  respond = () => (calls.at(-1) === "a" ? refusal(60) : message());
  expect(await pi([opening])).toBe(200);
  expect(await db.select().from(conversationBindings)).toHaveLength(0);
  advance(2);
  respond = message;
  await pi([opening, reply, next]);
  expect(calls).toEqual(["a", "b", "b"]);
  expect(await db.select().from(conversationBindings)).toMatchObject([
    { providerAccountId: "b" },
  ]);
});

test("a sessionless history follows its successful failover even after the original account resets", async () => {
  await pi([opening]);
  respond = () => (calls.at(-1) === "a" ? refusal(60) : message());
  expect(await pi([opening, reply, next])).toBe(200);
  expect(await db.select().from(bindingMoves)).toMatchObject([
    { fromAccountId: "a", toAccountId: "b", cause: "failover" },
  ]);
  advance(2);
  respond = message;
  await pi([opening, reply, next, reply, next]);
  expect(calls).toEqual(["a", "a", "b", "b"]);
  expect(await db.select().from(conversationBindings)).toHaveLength(1);
});

test("a forced primary waits for its reset without using a spare", async () => {
  await setPooling("a", false);
  await patchRoutingSettings(db, "claude", { forcePrimary: true });
  respond = () => refusal(3600);
  expect(await claude()).toBe(429);
  expect(await routed("thread")).toBe("a");
  expect(await routed("fresh")).toBe("a");
  advance(1);
  expect((await anonymous()).headers.get("retry-after")).toBe("3540");
  const fail = await anonymous({ "x-kleis-on-limit": "fail" });
  expect(fail.status).toBe(429);
  expect(fail.headers.has("retry-after")).toBe(false);
  expect(calls).toEqual(["a"]);
});

const recordedUsage = async () => {
  await flushProxyUsage();
  return db
    .select()
    .from(requestUsageBuckets)
    .orderBy(requestUsageBuckets.providerAccountId);
};

test("an excluded primary gets neither fresh conversations nor quota retries", async () => {
  expect(await routed("thread")).toBe("a");
  await setPooling("a", false);
  expect(await routed("thread")).toBe("b");
  respond = () => (calls.at(-1) === "b" ? refusal(3600) : message());
  expect(await claude()).toBe(429);
  expect(calls).toEqual(["b"]);
  expect(await routed("thread")).toBe("b");
  await pin("a");
  expect(await claude("pinned")).toBe(200);
  expect(calls.at(-1)).toBe("a");
});

test("pins prefer included seats and spread across excluded pins only when no healthy pin is included", async () => {
  await pin("a", "b", "off", "c");
  await setPooling("a", false);
  expect(await routed("first")).toBe("b");
  await claude("first");
  await claude("second");
  await setPooling("b", false);
  advance(31);
  await claude("third");
  expect(await routed("fourth")).toBe("b");
  await claude("fourth");
  expect(calls).toEqual(["b", "b", "a", "b"]);
});

test("an empty pool reports the opt-out without flagging an unused sign-in; pooling off uses the primary", async () => {
  await setPooling("a", false);
  await setPooling("b", false);
  expect(await routed("fresh")).toBeUndefined();
  expect(await claude("fresh")).toBe(400);
  await patchRoutingSettings(db, "claude", { pooling: false });
  await claude("primary");
  await patchRoutingSettings(db, "claude", { pooling: true });
  advance(24 * 60);
  const response = await anonymous();
  expect(await response.json()).toMatchObject({
    error: { type: "account_pool_empty" },
  });
  expect(
    (await findProviderAccountById(db, "a"))?.lastRefreshStatus
  ).toBeNull();
  expect(calls).toEqual(["a"]);
});

test("a sessionless continuation can bind to its opening account after it opts out", async () => {
  await pi([opening]);
  await setPooling("a", false);
  expect(await pi([opening, reply, next])).toBe(200);
  expect(calls).toEqual(["a", "a"]);
  expect(await db.select().from(conversationBindings)).toMatchObject([
    { providerAccountId: "a" },
  ]);
});

test("a warm excluded owner gets the first turn and can fail over to the only included seat", async () => {
  await claude();
  await setPooling("a", false);
  expect(await routed("thread")).toBe("a");
  respond = () => (calls.at(-1) === "a" ? refusal(60) : message());
  expect(await claude()).toBe(200);
  expect(calls).toEqual(["a", "a", "b"]);
  expect(await routed("thread")).toBe("b");
});

test.each(["idle", "failover"])(
  "an opt-out while the %s move is in flight cannot grant ownership",
  async (cause) => {
    const idle = cause === "idle";
    if (idle) respond = limits("5h", "0.99");
    await claude();
    await store.flush();
    if (idle) advance(61);
    respond = () => (!idle && calls.at(-1) === "a" ? refusal(60) : message());
    const gate = holdCreate();
    const pending = claude();
    await gate.started;
    try {
      await setPooling("b", false);
    } finally {
      gate.release();
    }
    expect(await pending).toBe(200);
    expect(calls).toEqual(idle ? ["a", "a"] : ["a", "a", "b"]);
    expect(await db.select().from(bindingMoves)).toEqual([]);
    expect(await db.select().from(conversationBindings)).toMatchObject([
      { providerAccountId: "a" },
    ]);
  }
);

test("a refused main turn streams once on the serving account even while the binding write stalls", async () => {
  await claude();
  await store.flush();
  await flushProxyUsage();
  await db.delete(requestUsageBuckets);
  const gate = holdCreate();
  respond = () =>
    calls.at(-1) === "a"
      ? refusal(3600)
      : stream(
          { type: "message_start", message: { usage: { input_tokens: 2000 } } },
          { type: "message_stop" }
        );
  try {
    advance(1);
    expect(await claude()).toBe(200);
    await gate.started;
    expect(await routed("thread")).toBe("b");
    expect(await recordedUsage()).toMatchObject([
      {
        providerAccountId: "a",
        requestCount: 1,
        rateLimitCount: 1,
        totalTokens: 0,
      },
      {
        providerAccountId: "b",
        requestCount: 1,
        successCount: 1,
        inputTokens: 2000,
      },
    ]);
  } finally {
    gate.release();
  }
  await claude();
  await store.flush();
  expect(calls).toEqual(["a", "a", "b", "b"]);
  expect(await db.select().from(bindingMoves)).toMatchObject([
    { cause: "failover", toAccountId: "b" },
  ]);
  expect(await db.select().from(conversationBindings)).toMatchObject([
    { providerAccountId: "b", contextTokens: 2000 },
  ]);
});

test("a CAS loser adopts the healthy winner without replaying a successful turn", async () => {
  await addSeat("e");
  await setPooling("e", false);
  await claude();
  await store.flush();
  const [row] = await db.select().from(conversationBindings);
  if (!row) throw new Error("Missing binding");
  const other = createBindingStore(db);
  respond = async () => {
    if (calls.at(-1) === "a") return refusal(3600);
    await other.move(row, "e", "manual", (id) => id);
    return message();
  };
  expect(await claude()).toBe(200);
  await flushProxyUsage();
  expect(calls).toEqual(["a", "a", "b"]);
  expect(await db.select().from(bindingMoves)).toMatchObject([
    { cause: "manual" },
  ]);
  expect((await store.get(row.id)).binding?.providerAccountId).toBe("e");
});

test("a Fable title can fail over without moving the main thread or blocking Sonnet", async () => {
  await claude();
  const title = () =>
    claude(
      "thread",
      { "x-claude-code-request-class": "title" },
      { model: "claude-fable-5" }
    );
  respond = () =>
    calls.at(-1) === "a"
      ? refusal(3600, "seven_day_overage_included")
      : message();
  expect(await title()).toBe(200);
  respond = limits("7d_oi", "0.7");
  await claude();
  expect(await routed("thread", "claude-fable-5")).toBe("b");
  expect(await routed("thread")).toBe("a");
  await title();
  advance(61);
  await title();
  expect(calls).toEqual(["a", "a", "b", "a", "b", "a"]);
  expect(await db.select().from(bindingMoves)).toEqual([]);
});

test("unbound calls skip shared blocks, wait for the first fully recovered seat and respect fail mode", async () => {
  respond = () =>
    calls.at(-1) === "a"
      ? refusal(3600, "five_hour", {
          "anthropic-ratelimit-unified-7d-utilization": "1",
          "anthropic-ratelimit-unified-7d-reset": String(
            Date.now() / 1000 + 14400
          ),
        })
      : refusal(7200);
  const response = await anonymous();
  expect(response.headers.get("retry-after")).toBe("7200");
  expect(await routed("next", "claude-opus")).toBe("b");
  const fail = await anonymous({ "x-kleis-on-limit": "fail" });
  expect(fail.status).toBe(429);
  expect(fail.headers.has("retry-after")).toBe(false);
  advance(121);
  respond = message;
  expect((await anonymous({}, "claude-opus")).status).toBe(200);
  expect(calls).toEqual(["a", "b", "b"]);
  expect(await db.select().from(conversationBindings)).toEqual([]);
});

test("a missing reset is rechecked even if unrelated headers refresh the snapshot", async () => {
  respond = () => refusal(null, "seven_day_overage_included");
  const fable = () => anonymous({}, "claude-fable");
  expect((await fable()).headers.get("retry-after")).toBe("10");
  advance(0.1);
  respond = limits("5h", "0.2");
  await anonymous();
  advance(0.1);
  expect((await fable()).status).toBe(200);
  expect(calls).toEqual(["a", "b", "a", "a"]);
});

test("an unknown reset prompts a recheck before the earliest confirmed recovery", async () => {
  respond = () =>
    calls.at(-1) === "a"
      ? refusal(null)
      : refusal(3600, "", {
          "anthropic-ratelimit-unified-5h-utilization": "1",
        });
  expect((await anonymous()).headers.get("retry-after")).toBe("10");
  expect(await routed("next")).toBe("b");
  expect(calls).toEqual(["a", "b"]);
});

test("a busy alternative caps a five-day wait, releases on completion and respects fail mode", async () => {
  const busy = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();
  let admissions = 0;
  respond = async () => {
    if (calls.at(-1) === "a") return refusal(5 * 86_400, "seven_day");
    if (calls.at(-1) === "e") return message();
    if (++admissions === 2) busy.resolve(undefined);
    await gate.promise;
    return message();
  };
  const requests = Promise.all([anonymous(), anonymous()]);
  await busy.promise;
  try {
    const wait = await anonymous();
    expect(wait.status).toBe(429);
    expect(wait.headers.get("retry-after")).toBe("10");
    const fail = await anonymous({ "x-kleis-on-limit": "fail" });
    expect(fail.status).toBe(429);
    expect(fail.headers.has("retry-after")).toBe(false);
    await addSeat("e");
    await pin("a", "b", "e");
    expect((await anonymous()).status).toBe(200);
    expect(calls.at(-1)).toBe("e");
  } finally {
    gate.resolve(undefined);
  }
  await requests;
  await pin("a", "b");
  expect((await anonymous()).status).toBe(200);
  expect(admissions).toBe(3);
});

test("two rejected alternatives prompt a short wait when another seat is untried", async () => {
  await addSeat("e");
  await addSeat("f");
  respond = () => refusal(1800, "");
  const response = await anonymous();
  expect(response.headers.get("retry-after")).toBe("10");
  expect(new Set(calls).size).toBe(3);
  respond = message;
  expect((await anonymous()).status).toBe(200);
  expect(new Set(calls).size).toBe(4);
  expect(calls).toHaveLength(4);
});

test("a shorter overlapping refusal and a fresh meter reading cannot clear a longer rest", async () => {
  const started = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<Response>();
  respond = () => {
    started.resolve(undefined);
    return gate.promise;
  };
  const earlier = anonymous();
  await started.promise;
  respond = () => (calls.at(-1) === "a" ? refusal(3600) : message());
  await anonymous();
  gate.resolve(refusal(60));
  await earlier;
  advance(2);
  respond = message;
  await anonymous();
  expect(calls.at(-1)).toBe("b");
  await pin("a");
  respond = limits("5h", "0.01");
  await anonymous();
  await pin();
  await anonymous();
  expect(calls.at(-1)).toBe("b");
  advance(58);
  await anonymous();
  expect(calls.at(-1)).toBe("a");
});

test("an explicit opt-out or a pin edit during refusal prevents replay", async () => {
  await patchRoutingSettings(db, "claude", { failover: false });
  respond = () => refusal(3600);
  expect(await claude()).toBe(429);
  advance(61);
  await patchRoutingSettings(db, "claude", { failover: true });
  respond = async () => {
    await pin("a", "off");
    return refusal(3600);
  };
  expect(await claude()).toBe(429);
  expect(calls).toEqual(["a", "a"]);
});

test.each([{ forcePrimary: true }, { failover: false }])(
  "the primary honors a routing edit during a refusal: %j",
  async (patch) => {
    respond = async () => {
      await patchRoutingSettings(db, "claude", patch);
      return refusal(3600);
    };
    const response = await anonymous();
    expect(response.headers.get("retry-after")).toBe("3600");
    expect(calls).toEqual(["a"]);
  }
);

test("an unreadable rejection reports the named meter without resting or replaying the owner", async () => {
  const model = "claude-opus-5";
  const headers = refusal(3600, "seven_day_opus", {
    "anthropic-ratelimit-unified-5h-utilization": "0.25",
  }).headers;
  respond = () => new Response("{", { status: 429, headers });
  expect(await claude("thread", {}, { model })).toBe(429);
  const shown = await app.request(`/api/limits?session=thread&model=${model}`, {
    headers: { authorization: `Bearer ${key.key}` },
  });
  expect(await shown.json()).toMatchObject({
    accounts: [
      {
        id: "a",
        routed: true,
        windows: [
          { usedPercent: 25, scope: { kind: "all" } },
          {
            usedPercent: 100,
            scope: { kind: "model", models: ["claude-opus"] },
          },
        ],
      },
    ],
  });
  respond = message;
  expect(await claude("thread", {}, { model })).toBe(200);
  expect(calls).toEqual(["a", "a"]);
});

test("an HTTP success with a stream error, ambiguous 429s and terminal billing never trigger replay", async () => {
  const rate = { type: "rate_limit_error" };
  const headers = refusal(3600).headers;
  for (const response of [
    stream({ type: "error", error: rate }),
    new Response("{", { status: 429, headers }),
    Response.json({ error: rate }, { status: 429 }),
    refusal(3600, "five_hour", { "x-should-retry": "false" }),
    Response.json(
      { error: { ...rate, details: { error_code: "credits_required" } } },
      { status: 429, headers }
    ),
    Response.json(
      { error: { ...rate, code: "spend_limit_reached" } },
      { status: 429, headers }
    ),
  ]) {
    respond = () => response;
    calls.length = 0;
    await claude();
    expect(calls).toEqual(["a"]);
  }
});

test("a network failure on the alternate never spends on a third seat or moves the owner", async () => {
  await addSeat("e");
  respond = () => {
    if (calls.at(-1) === "a") return refusal(3600);
    throw new Error("Connection lost");
  };
  expect(await claude()).toBe(500);
  expect(calls).toEqual(["a", "b"]);
  expect(await db.select().from(bindingMoves)).toEqual([]);
});

test("even a portable first Codex quota refusal stays on its owner", async () => {
  respond = () =>
    Response.json({ error: { type: "usage_limit_reached" } }, { status: 429 });
  expect(await codex("thread")).toBe(429);
  respond = message;
  await codex("thread", {
    input: [{ type: "compaction", encrypted_content: "opaque" }],
  });
  expect(calls).toEqual(["c", "c"]);
});

test("a pool wait counts each HTTP refusal once, including the last alternate", async () => {
  await addSeat("e");
  respond = () => refusal(3600);
  expect((await anonymous()).status).toBe(429);
  const rows = await recordedUsage();
  expect(rows.map((row) => row.providerAccountId)).toEqual(["a", "b", "e"]);
  for (const row of rows)
    expect(row).toMatchObject({
      requestCount: 1,
      rateLimitCount: 1,
      totalTokens: 0,
    });
});

test("failover holds SSE slots through the first frame and releases them on cancellation or EOF", async () => {
  const frame = await stream({
    type: "message_start",
    message: { usage: { input_tokens: 7 } },
  }).bytes();
  respond = () => {
    if (calls.at(-1) === "a") return refusal(3600);
    const body = new ReadableStream({
      start: (controller) => controller.enqueue(frame),
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const first = await anonymous();
  const second = await anonymous();
  const drain = async () => {
    const response = await anonymous();
    expect(response.status).toBe(200);
    await response.text();
  };
  const reader = first.body?.getReader();
  try {
    expect((await reader?.read())?.done).toBe(false);
    respond = () =>
      stream({ type: "error", error: { type: "overloaded_error" } });
    expect((await anonymous()).status).toBe(429);
    await reader?.cancel();
    await drain();
    respond = () => stream({ type: "message_stop" });
    await drain();
    const rows = await recordedUsage();
    expect(rows.find((row) => row.providerAccountId === "b")).toMatchObject({
      requestCount: 3,
      clientErrorCount: 1,
      serverErrorCount: 1,
      successCount: 1,
      inputTokens: 7,
    });
  } finally {
    await reader?.cancel();
    await second.body?.cancel();
  }
});
