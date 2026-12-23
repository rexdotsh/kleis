import { afterAll, expect, test } from "bun:test";
import { migrate } from "drizzle-orm/libsql/migrator";
import { Hono } from "hono";

const originalDatabaseUrl = process.env.TURSO_CONNECTION_URL;
const originalDatabaseToken = process.env.TURSO_AUTH_TOKEN;
const originalAdminToken = process.env.ADMIN_TOKEN;
const originalFetch = globalThis.fetch;
process.env.TURSO_CONNECTION_URL = ":memory:";
process.env.TURSO_AUTH_TOKEN = "";
process.env.ADMIN_TOKEN = "test-admin-token";

const { db } = await import("../../src/db");
const { modelsRoutes } = await import("../../src/http/routes/models");
const { refreshCodexModelIds } =
  await import("../../src/domain/models/models-dev");
const { createApiKey, updateApiKey } =
  await import("../../src/db/repositories/api-keys");
const { upsertProviderAccount } =
  await import("../../src/db/repositories/provider-accounts");
await migrate(db, { migrationsFolder: "./drizzle/migrations" });

afterAll(() => {
  globalThis.fetch = originalFetch;
  if (originalDatabaseUrl === undefined) {
    Reflect.deleteProperty(process.env, "TURSO_CONNECTION_URL");
  } else {
    process.env.TURSO_CONNECTION_URL = originalDatabaseUrl;
  }
  if (originalAdminToken === undefined) {
    Reflect.deleteProperty(process.env, "ADMIN_TOKEN");
  } else {
    process.env.ADMIN_TOKEN = originalAdminToken;
  }
  if (originalDatabaseToken === undefined) {
    Reflect.deleteProperty(process.env, "TURSO_AUTH_TOKEN");
  } else {
    process.env.TURSO_AUTH_TOKEN = originalDatabaseToken;
  }
});

test("public models discovery cannot force a new upstream fetch", async () => {
  let fetchCount = 0;
  globalThis.fetch = ((url, init) => {
    if (String(url) === "https://models.dev/api.json") {
      fetchCount++;
    }
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    return Promise.resolve(
      Response.json({ anthropic: { id: "anthropic", models: {} } })
    );
  }) as typeof fetch;
  const app = new Hono().route("/", modelsRoutes);

  const unauthorized = await app.request("http://localhost/api.json?refresh=1");
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get("Cache-Control")).toBe("no-store");
  expect(fetchCount).toBe(0);

  const publicDiscovery = await app.request("http://localhost/api.json");
  expect(publicDiscovery.status).toBe(200);
  expect(fetchCount).toBe(1);

  const wrongToken = await app.request(
    "http://localhost/api.json?refresh=true",
    {
      headers: { Authorization: "Bearer wrong" },
    }
  );
  expect(wrongToken.status).toBe(401);
  expect(fetchCount).toBe(1);

  const adminRefresh = await app.request(
    "http://localhost/api.json?refresh=1",
    {
      headers: { Authorization: "Bearer test-admin-token" },
    }
  );
  expect(adminRefresh.status).toBe(200);
  expect(fetchCount).toBe(2);
});

const app = new Hono().route("/", modelsRoutes);

const serveUpstream = (claudeName: string) => {
  globalThis.fetch = (() =>
    Promise.resolve(
      Response.json({
        anthropic: {
          id: "anthropic",
          models: { "claude-fake": { id: "claude-fake", name: claudeName } },
        },
        openai: {
          id: "openai",
          models: { "gpt-6-fake": { id: "gpt-6-fake", name: "GPT Fake" } },
        },
      })
    )) as typeof fetch;
  return app.request("http://localhost/api.json?refresh=1", {
    headers: { Authorization: "Bearer test-admin-token" },
  });
};

const requestScoped = (token: string, ifNoneMatch?: string) =>
  app.request(`http://localhost/api/${token}/api.json`, {
    headers: ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {},
  });

const kleisModelIds = async (response: Response): Promise<string[]> => {
  const body = (await response.json()) as {
    kleis: { models: Record<string, unknown> };
  };
  return Object.keys(body.kleis.models);
};

for (const provider of ["claude", "codex"] as const) {
  await upsertProviderAccount(db, {
    provider,
    accountId: `fake-${provider}-account`,
    accessToken: "fake-access-token",
    refreshToken: "fake-refresh-token",
    expiresAt: Date.now() + 3_600_000,
    metadata: null,
    now: Date.now(),
  });
}
const claudeKey = await createApiKey(
  db,
  { providerScopes: ["claude"] },
  Date.now()
);
const codexKey = await createApiKey(
  db,
  { providerScopes: ["codex"] },
  Date.now()
);

test.each([
  ["models.dev refreshes", () => serveUpstream("Claude Fake v2")],
  [
    "the key's scopes change",
    (keyId: string) =>
      updateApiKey(db, keyId, {
        label: null,
        providerScopes: ["codex"],
        modelScopes: null,
        accountScopes: null,
        expiresAt: null,
      }),
  ],
])(
  "catalog revalidates with its ETag until %s",
  async (_change, changeCatalog) => {
    await serveUpstream("Claude Fake v1");
    const key = await createApiKey(
      db,
      { providerScopes: ["claude"] },
      Date.now()
    );
    const token = key.modelsDiscoveryToken;
    const first = await requestScoped(token);
    const etag = first.headers.get("ETag");
    const firstBody = await first.text();
    expect(first.status).toBe(200);
    expect(etag).toBeTruthy();

    for (const ifNoneMatch of [`${etag}`, `"stale", W/${etag}`, "*"]) {
      const revalidated = await requestScoped(token, ifNoneMatch);
      expect(revalidated.status).toBe(304);
      expect(revalidated.headers.get("ETag")).toBe(etag);
      expect(await revalidated.text()).toBe("");
    }

    await changeCatalog(key.id);
    const changed = await requestScoped(token, `${etag}`);
    expect(changed.status).toBe(200);
    expect(changed.headers.get("ETag")).not.toBe(etag);
    expect(await changed.text()).not.toBe(firstBody);
  }
);

test("models.dev is downloaded again only when its ETag changes", async () => {
  let version = "v1";
  let downloads = 0;
  let requests = 0;
  globalThis.fetch = ((url, init) => {
    if (String(url) !== "https://models.dev/api.json") {
      return Promise.resolve(new Response("down", { status: 503 }));
    }
    requests++;
    const etag = `W/"${version}"`;
    if (new Headers(init?.headers).get("if-none-match") === etag) {
      return Promise.resolve(new Response(null, { status: 304 }));
    }
    downloads++;
    return Promise.resolve(
      Response.json(
        { anthropic: { models: { [`claude-${version}`]: {} } } },
        { headers: { ETag: etag } }
      )
    );
  }) as typeof fetch;
  const load = async (refresh: boolean) =>
    kleisModelIds(
      await app.request(
        `http://localhost/api/${claudeKey.modelsDiscoveryToken}/api.json${refresh ? "?refresh=1" : ""}`,
        { headers: { Authorization: "Bearer test-admin-token" } }
      )
    );

  expect(await load(true)).toEqual(["anthropic/claude-v1"]);
  expect(await load(true)).toEqual(["anthropic/claude-v1"]);
  expect(await load(false)).toEqual(["anthropic/claude-v1"]);
  expect({ requests, downloads }).toEqual({ requests: 2, downloads: 1 });

  version = "v2";
  expect(await load(true)).toEqual(["anthropic/claude-v2"]);
  expect({ requests, downloads }).toEqual({ requests: 3, downloads: 2 });
});

test("one key's ETag never revalidates another key's catalog", async () => {
  await serveUpstream("Claude Fake");
  const claude = await requestScoped(claudeKey.modelsDiscoveryToken);
  const codex = await requestScoped(codexKey.modelsDiscoveryToken);
  const claudeEtag = `${claude.headers.get("ETag")}`;
  const codexEtag = `${codex.headers.get("ETag")}`;
  expect(claudeEtag).not.toBe(codexEtag);

  const codexWithClaudeEtag = await requestScoped(
    codexKey.modelsDiscoveryToken,
    claudeEtag
  );
  expect(codexWithClaudeEtag.status).toBe(200);
  expect(await kleisModelIds(codexWithClaudeEtag)).toEqual(["gpt-6-fake"]);

  const claudeWithCodexEtag = await requestScoped(
    claudeKey.modelsDiscoveryToken,
    codexEtag
  );
  expect(claudeWithCodexEtag.status).toBe(200);
  expect(await kleisModelIds(claudeWithCodexEtag)).toEqual([
    "anthropic/claude-fake",
  ]);
});

const modes = (...names: string[]) => ({
  experimental: { modes: Object.fromEntries(names.map((name) => [name, {}])) },
});
const openai = {
  id: "openai",
  models: {
    "gpt-6.2-sol": modes("fast", "flex", "ultrafast"),
    "gpt-6.1-terra": modes("fast", "flex", "ultrafast"),
    "gpt-6.2-sol-healthcare": modes("fast"),
  },
};
const codexList = {
  id: "openai-codex",
  models: {
    "gpt-6.2-sol": {
      id: "gpt-6.2-sol",
      type: "chat",
      ...modes("fast", "ultrafast"),
    },
    "gpt-6.1-terra": { id: "gpt-6.1-terra", type: "chat", ...modes("fast") },
    "gpt-image-2": { id: "gpt-image-2", type: "image" },
  },
};
const listedCatalog = {
  "gpt-6.2-sol": ["fast", "ultrafast"],
  "gpt-6.1-terra": ["fast"],
};

const requestCodexCatalog = (refresh = false) =>
  app.request(
    `http://localhost/api/${codexKey.modelsDiscoveryToken}/api.json${refresh ? "?refresh=1" : ""}`,
    refresh ? { headers: { Authorization: "Bearer test-admin-token" } } : {}
  );
const refreshWithList = (list: () => Promise<Response>) => {
  globalThis.fetch = ((url) =>
    String(url).endsWith("/openai-codex.json")
      ? list()
      : Promise.resolve(Response.json({ openai }))) as typeof fetch;
  return requestCodexCatalog(true);
};
const offered = async (response: Response) => {
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    kleis: { models: Record<string, ReturnType<typeof modes>> };
  };
  return Object.fromEntries(
    Object.entries(body.kleis.models).map(([id, model]) => [
      id,
      Object.keys(model.experimental.modes),
    ])
  );
};

test("catalog requests don't wait for models.dev's ChatGPT plan list", async () => {
  let deliverList: (response: Response) => void = () => undefined;
  const pending = await refreshWithList(
    () => new Promise((resolve) => (deliverList = resolve))
  );
  expect(pending.status).toBe(200);

  deliverList(Response.json(codexList));
  await refreshCodexModelIds();
  expect(await offered(await requestCodexCatalog())).toEqual(listedCatalog);
});

test.each([
  [
    "malformed",
    () =>
      Response.json({
        id: "openai-codex",
        models: { "unrelated-wrapper-key": { type: "chat" } },
      }),
  ],
  ["failed", () => new Response("down", { status: 503 })],
])(
  "a %s ChatGPT plan list refresh keeps the last good list",
  async (_name, badList) => {
    await refreshWithList(() => Promise.resolve(Response.json(codexList)));
    await refreshCodexModelIds();
    await refreshWithList(() => Promise.resolve(badList()));
    await refreshCodexModelIds();
    expect(await offered(await requestCodexCatalog())).toEqual(listedCatalog);
  }
);
