import { createClient, type InValue } from "@libsql/client";
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { Hono } from "hono";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { apiKeys, providerAccounts } from "../../src/db/schema";

// Run through dropped-database-connection.test.ts, which starts this file in
// its own process. The app talks to a fake Turso server that runs statements
// on an in-memory database and closes the connection instead of answering for
// the next `drops` requests.
type HranaValue = { type: string; value?: string | number };
type HranaRequest = {
  type: string;
  stmt?: { sql: string; args?: HranaValue[] };
};

const stored = createClient({ url: ":memory:" });
let drops = 0;
let requests = 0;

const toHrana = (value: unknown): HranaValue => {
  if (value === null) {
    return { type: "null" };
  }
  return typeof value === "number"
    ? { type: "integer", value: String(value) }
    : { type: "text", value: String(value) };
};

const fromHrana = ({ type, value }: HranaValue): InValue =>
  type === "integer" ? Number(value) : (value ?? null);

const execute = async ({
  sql,
  args = [],
}: NonNullable<HranaRequest["stmt"]>) => {
  const { columns, rows } = await stored.execute({
    sql,
    args: args.map(fromHrana),
  });
  return {
    cols: columns.map((name) => ({ name })),
    rows: rows.map((row) => Array.from(row, toHrana)),
    affected_row_count: 0,
    last_insert_rowid: null,
  };
};

const answer = async (body: string): Promise<string> => {
  const pipeline = (JSON.parse(body) as { requests: HranaRequest[] }).requests;
  const results = await Promise.all(
    pipeline.map(async ({ type, stmt }) => ({
      type: "ok",
      response: { type, ...(stmt ? { result: await execute(stmt) } : {}) },
    }))
  );
  return JSON.stringify({ baton: null, base_url: null, results });
};

const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => {
    body += String(chunk);
  });
  request.on("end", () => {
    requests++;
    if (drops > 0) {
      drops--;
      request.socket.destroy();
      return;
    }
    answer(body).then(
      (result) => {
        response.setHeader("content-type", "application/json");
        response.end(result);
      },
      () => request.socket.destroy()
    );
  });
});
await new Promise<void>((resolve) => {
  server.listen(0, "127.0.0.1", resolve);
});
const { port } = server.address() as AddressInfo;
process.env.TURSO_CONNECTION_URL = `http://127.0.0.1:${port}`;
process.env.TURSO_AUTH_TOKEN = "";

const { db } = await import("../../src/db");
const { invalidateLookupCaches } = await import("../../src/db/lookup-cache");
const { installErrorHandler } = await import("../../src/http/error-handler");
const { requireProxyApiKey } =
  await import("../../src/http/middleware/api-key-auth");
const { modelsRoutes } = await import("../../src/http/routes/models");
const { proxyRoutes } = await import("../../src/http/routes/proxy");

const app = new Hono();
installErrorHandler(app);
app.route("/", modelsRoutes);
app.use("/anthropic/v1/*", requireProxyApiKey);
app.route("/", proxyRoutes);

const local = drizzle(stored);
await migrate(local, { migrationsFolder: "./drizzle/migrations" });
const now = Date.now();
await local.insert(apiKeys).values({
  id: "key",
  key: "kleis_fake",
  modelsDiscoveryToken: "fake_models_token",
  createdAt: now,
});
await local.insert(providerAccounts).values({
  id: "account",
  provider: "claude",
  isPrimary: true,
  accessToken: "fake-token",
  expiresAt: now + 24 * 60 * 60_000,
  createdAt: now,
  updatedAt: now,
});

spyOn(console, "warn").mockImplementation(() => undefined);
const upstream = spyOn(globalThis, "fetch").mockImplementation(((url) =>
  Promise.resolve(
    Response.json(
      String(url).startsWith("https://models.dev/")
        ? { anthropic: { id: "anthropic", models: {} } }
        : { content: [] }
    )
  )) as typeof fetch);

beforeEach(() => {
  invalidateLookupCaches();
  drops = 0;
  requests = 0;
});

afterAll(() => {
  upstream.mockRestore();
  server.close();
});

test.each([
  [
    "proxy request",
    () =>
      app.request("/anthropic/v1/messages", {
        method: "POST",
        headers: { authorization: "Bearer kleis_fake" },
        body: JSON.stringify({ model: "claude-fake", messages: [] }),
      }),
  ],
  ["scoped model list", () => app.request("/api/fake_models_token/api.json")],
] as const)("a %s survives one dropped connection", async (_name, send) => {
  drops = 1;
  const response = await send();
  await response.text();
  expect(response.status).toBe(200);
  expect(drops).toBe(0);
});

const read = () => db.select().from(apiKeys);
const write = () =>
  db.update(apiKeys).set({ label: "renamed" }).where(eq(apiKeys.id, "key"));

test.each([
  ["a read is sent twice", read, 2],
  ["a batch of reads is sent twice", () => db.batch([read(), read()]), 2],
  ["a write is sent once", write, 1],
  ["a write that returns rows is sent once", () => write().returning(), 1],
  ["a batch with a write is sent once", () => db.batch([read(), write()]), 1],
] as const)(
  "while connections keep dropping, %s",
  async (_name, run, expected) => {
    drops = Number.POSITIVE_INFINITY;
    await expect((async () => await run())()).rejects.toThrow();
    expect(requests).toBe(expected);
  }
);
