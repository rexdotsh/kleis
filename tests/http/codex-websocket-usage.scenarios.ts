import { beforeEach, expect, spyOn, test } from "bun:test";
import { migrate } from "drizzle-orm/libsql/migrator";
import { Hono } from "hono";
import * as webSocket from "../../src/providers/proxies/codex-websocket";

if (
  process.env.TURSO_CONNECTION_URL !== ":memory:" ||
  process.env.TURSO_AUTH_TOKEN
) {
  throw new Error("WebSocket usage scenarios require an in-memory database");
}
globalThis.fetch = (async () => {
  throw new Error("Unexpected HTTP fallback");
}) as typeof fetch;

const { db } = await import("../../src/db");
const { requestUsageBuckets } = await import("../../src/db/schema");
const { createApiKey } = await import("../../src/db/repositories/api-keys");
const { upsertProviderAccount } =
  await import("../../src/db/repositories/provider-accounts");
const { requireProxyApiKey } =
  await import("../../src/http/middleware/api-key-auth");
const { proxyRoutes, flushProxyUsage } =
  await import("../../src/http/routes/proxy");
await migrate(db, { migrationsFolder: "./drizzle/migrations" });
const key = await createApiKey(db, {}, Date.now());
await upsertProviderAccount(db, {
  provider: "codex",
  accountId: "fake-codex-account",
  label: "Fake Codex",
  accessToken: "fake-token",
  refreshToken: "fake-refresh",
  expiresAt: Date.now() + 3_600_000,
  metadata: null,
  now: Date.now(),
});
const app = new Hono().use("*", requireProxyApiKey).route("/", proxyRoutes);
const request = (...frames: (Event | Record<string, unknown>)[]) => {
  webSocket.setCodexWebSocketConstructorForTests(
    class extends EventTarget {
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send() {
        for (const frame of frames) {
          this.dispatchEvent(
            frame instanceof Event
              ? frame
              : new MessageEvent("message", { data: JSON.stringify(frame) })
          );
        }
      }
      close() {}
    }
  );
  return app.request("/openai/v1/responses", {
    method: "POST",
    headers: { authorization: `Bearer ${key.key}` },
    body: JSON.stringify({ model: "gpt-fake", stream: true }),
  });
};
const recorded = async () => {
  await flushProxyUsage();
  return db.select().from(requestUsageBuckets);
};
beforeEach(async () => {
  await flushProxyUsage();
  await db.delete(requestUsageBuckets);
});

const created = { type: "response.created" };
const usage = { input_tokens: 7, output_tokens: 2 };

test.each([
  { when: "first frame", prefix: [], status: 429 },
  { when: "midstream", prefix: [created], status: 200 },
])(
  "a rate limit counts the failed turn and tokens once ($when)",
  async ({ prefix, status }) => {
    const failure = {
      type: "response.failed",
      response: { error: { code: "usage_limit_reached" }, usage },
    };
    const response = await request(...prefix, failure);
    expect(response.status).toBe(status);
    if (status === 200) {
      expect(await response.text()).toContain("usage_limit_reached");
    }
    expect(await recorded()).toMatchObject([
      {
        requestCount: 1,
        successCount: 0,
        rateLimitCount: 1,
        inputTokens: 7,
        outputTokens: 2,
      },
    ]);
    if (status === 429) expect(await response.json()).toEqual(failure);
  }
);

test("a first-frame completion includes tokens in the current usage bucket", async () => {
  const startedAt = Date.now();
  const response = await request({
    type: "response.completed",
    response: { usage },
  });
  await response.text();
  const rows = await recorded();
  expect(rows).toMatchObject([
    { requestCount: 1, successCount: 1, inputTokens: 7, outputTokens: 2 },
  ]);
  expect(rows[0]?.lastRequestAt).toBeGreaterThanOrEqual(startedAt);
});

test("a repeated stream termination cannot change the outcome or add tokens", async () => {
  const relay = spyOn(webSocket, "tryProxyCodexWebSocket").mockImplementation(
    async ({ onTokenUsage, onStreamEnd }) => {
      for (const status of [200, 502]) {
        onTokenUsage?.({
          inputTokens: 7,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        });
        onStreamEnd?.(status);
      }
      return new Response("data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    }
  );
  try {
    await (await request()).text();
    expect(await recorded()).toMatchObject([
      { requestCount: 1, successCount: 1, inputTokens: 7, outputTokens: 2 },
    ]);
  } finally {
    relay.mockRestore();
  }
});

test("a pending stream only counts when cancelled", async () => {
  const response = await request(created);
  expect(await recorded()).toEqual([]);
  await response.body?.cancel();
  expect(await recorded()).toMatchObject([
    { requestCount: 1, successCount: 0, clientErrorCount: 1 },
  ]);
});

test("a socket closing after output counts as an upstream failure", async () => {
  const response = await request(created, new Event("close"));
  await expect(response.text()).rejects.toThrow();
  expect(await recorded()).toMatchObject([
    {
      requestCount: 1,
      successCount: 0,
      serverErrorCount: 1,
      upstreamErrorCount: 1,
    },
  ]);
});
