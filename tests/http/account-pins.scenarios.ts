import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/libsql/migrator";
import { Hono } from "hono";

if (
  process.env.TURSO_CONNECTION_URL !== ":memory:" ||
  process.env.TURSO_AUTH_TOKEN !== ""
) {
  throw new Error(
    "Account pin scenarios require an isolated in-memory database"
  );
}

const { db } = await import("../../src/db");
const { providerAccounts } = await import("../../src/db/schema");
const { updateProviderAccountTokens } =
  await import("../../src/db/repositories/provider-accounts");
const {
  createApiKey,
  findActiveApiKeyByValue,
  findApiKeyById,
  listApiKeys,
  revokeApiKey,
} = await import("../../src/db/repositories/api-keys");
const { findProviderAccountsByIds, MissingPinnedAccountError } =
  await import("../../src/db/repositories/provider-accounts");
const { adminAccountsRoutes } =
  await import("../../src/http/routes/admin-accounts");
const { adminKeysRoutes } = await import("../../src/http/routes/admin-keys");
await migrate(db, { migrationsFolder: "./drizzle/migrations" });

const app = new Hono()
  .route("/accounts", adminAccountsRoutes)
  .route("/keys", adminKeysRoutes);
const remove = (id: string) =>
  app.request(`/accounts/${id}`, { method: "DELETE" });
const write = (path: string, body: object, method = "POST") =>
  app.request(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const add = async (isPrimary = false) => {
  const id = crypto.randomUUID();
  await db.insert(providerAccounts).values({
    id,
    provider: "codex",
    isPrimary,
    accessToken: "fake",
    expiresAt: Date.now() + 3_600_000,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  return id;
};

test("deletion preserves a key's pin until explicit reassignment", async () => {
  const primary = await add(true);
  const pinned = await add();
  const key = await createApiKey(db, { accountScopes: [pinned] }, Date.now());
  const response = await remove(pinned);
  expect(response.status).toBe(409);
  const scopes =
    (await findActiveApiKeyByValue(db, key.key, Date.now()))?.accountScopes ??
    [];
  expect(scopes).toEqual([pinned]);

  expect(
    (await write(`/keys/${key.id}`, { accountScopes: [primary] }, "PATCH"))
      .status
  ).toBe(200);
  expect((await remove(pinned)).status).toBe(200);
  expect((await remove(pinned)).status).toBe(404);
  expect((await remove(primary)).status).toBe(409);
  expect(
    (await findActiveApiKeyByValue(db, key.key, Date.now()))?.accountScopes
  ).toEqual([primary]);
  // An in-flight request can still hold the original scopes.
  await expect(findProviderAccountsByIds(db, scopes)).rejects.toThrow(
    MissingPinnedAccountError
  );
});

test.each(["revoked", "expired"])(
  "%s keys keep their pins until explicitly removed",
  async (state) => {
    const id = await add();
    const key = await createApiKey(
      db,
      {
        accountScopes: [id],
        expiresAt: state === "expired" ? Date.now() - 1 : null,
      },
      Date.now()
    );
    if (state === "revoked") await revokeApiKey(db, key.id, Date.now());
    expect((await remove(id)).status).toBe(409);
  }
);

// Commit another admin's change after a read, before the handler gets its result.
const afterRead = (table: string, change: () => Promise<void>) => {
  const client = db.$client;
  const execute = client.execute.bind(client);
  client.execute = (async (statement: Parameters<typeof client.execute>[0]) => {
    const result = await execute(statement);
    const text = typeof statement === "string" ? statement : statement.sql;
    if (text.startsWith("select") && text.includes(`from "${table}"`)) {
      client.execute = execute;
      await change();
    }
    return result;
  }) as typeof client.execute;
};

test.each(["POST", "PATCH"])(
  "%s cannot commit a pin deleted after validation",
  async (method) => {
    const id = await add();
    const key = await createApiKey(db, {}, Date.now());
    const before = (await listApiKeys(db)).length;
    afterRead("provider_accounts", async () => {
      expect((await remove(id)).status).toBe(200);
    });
    const response = await write(
      method === "POST" ? "/keys" : `/keys/${key.id}`,
      { accountScopes: [id] },
      method
    );
    expect(response.status).toBe(409);
    expect((await listApiKeys(db)).length).toBe(before);
    expect((await findApiKeyById(db, key.id))?.accountScopes).toBeNull();
  }
);

test.each([
  [{ label: "Renamed" }, 200, "Renamed"],
  [{ accountId: "other-team" }, 409, null],
  [{ metadata: { email: "fake@example.com" } }, 409, null],
] as const)(
  "a profile edit cannot erase an identity learned during refresh: %j",
  async (patch, status, label) => {
    const id = await add();
    const accountId = `fake-team-${id}`;
    afterRead("provider_accounts", async () => {
      await updateProviderAccountTokens(db, id, {
        accessToken: "fake-rotated",
        refreshToken: "fake-refresh",
        expiresAt: Date.now() + 3_600_000,
        accountId,
        metadata: {
          provider: "codex",
          chatgptAccountId: accountId,
          chatgptUserId: "fake-user",
          email: null,
          scope: null,
        },
        lastRefreshStatus: "success",
        now: Date.now(),
      });
    });

    const response = await write(`/accounts/${id}`, patch, "PATCH");
    expect(response.status).toBe(status);
    expect(await findRoutingCandidates(db, "codex", [id])).toMatchObject([
      {
        id,
        label,
        accountId,
        accountUserId: "fake-user",
        metadata: { chatgptAccountId: accountId },
        accessToken: "fake-rotated",
      },
    ]);
  }
);

test("renewing an expired key cannot erase a concurrent pin", async () => {
  const id = await add();
  const key = await createApiKey(db, { expiresAt: Date.now() - 1 }, Date.now());
  const path = `/keys/${key.id}`;
  afterRead("api_keys", async () => {
    expect((await write(path, { accountScopes: [id] }, "PATCH")).status).toBe(
      200
    );
  });
  expect((await write(path, { expiresAt: null }, "PATCH")).status).toBe(409);
  expect((await findApiKeyById(db, key.id))?.accountScopes).toEqual([id]);
  expect(
    (await findActiveApiKeyByValue(db, key.key, Date.now()))?.id
  ).toBeUndefined();
});

test("an orphaned pin cannot authorize or rotate until repaired", async () => {
  const id = await add();
  const key = await createApiKey(db, { accountScopes: [id] }, Date.now());
  await db.delete(providerAccounts).where(eq(providerAccounts.id, id));
  expect(
    (await findActiveApiKeyByValue(db, key.key, Date.now()))?.id
  ).toBeUndefined();
  expect((await write(`/keys/${key.id}/rotate`, {})).status).toBe(409);
  const replacement = await add();
  expect(
    (await write(`/keys/${key.id}`, { accountScopes: [replacement] }, "PATCH"))
      .status
  ).toBe(200);
  expect(
    (await findActiveApiKeyByValue(db, key.key, Date.now()))?.accountScopes
  ).toEqual([replacement]);
});

test.each([
  { providerScopes: ["codex"] },
  { modelScopes: ["gpt-fake"] },
  { expiresAt: Date.now() + 3_600_000 },
])(
  "renaming a key cannot undo a concurrent restriction: %j",
  async (change) => {
    const key = await createApiKey(db, {}, Date.now());
    const path = `/keys/${key.id}`;
    afterRead("api_keys", async () => {
      expect((await write(path, change, "PATCH")).status).toBe(200);
    });

    const response = await write(path, { label: "Renamed" }, "PATCH");
    expect(response.status).toBe(409);
    expect(await findApiKeyById(db, key.id)).toMatchObject(change);
  }
);

const legacyKey = async (providerScopeJson: string) => {
  const key = await createApiKey(db, {}, Date.now());
  await db.run(
    sql`update api_keys set provider_scope_json = ${providerScopeJson} where id = ${key.id}`
  );
  return key;
};

test.each(['[ "copilot", "codex" ]', '"codex"', "codex"])(
  "editing a legacy key preserves its provider restriction: %s",
  async (providerScopeJson) => {
    const key = await legacyKey(providerScopeJson);
    const response = await write(
      `/keys/${key.id}`,
      { label: "Renamed" },
      "PATCH"
    );
    expect(response.status).toBe(200);
    expect(
      await findActiveApiKeyByValue(db, key.key, Date.now())
    ).toMatchObject({
      label: "Renamed",
      providerScopes: ["codex"],
    });
  }
);

test("a removed provider cannot become unrestricted through a key edit", async () => {
  const key = await legacyKey('["copilot"]');
  const path = `/keys/${key.id}`;
  expect((await write(path, { label: "Renamed" }, "PATCH")).status).toBe(200);
  expect((await write(path, { providerScopes: null }, "PATCH")).status).toBe(
    400
  );
  expect(await findActiveApiKeyByValue(db, key.key, Date.now())).toBeNull();

  expect(
    (await write(path, { providerScopes: ["claude"] }, "PATCH")).status
  ).toBe(200);
  expect(
    (await findActiveApiKeyByValue(db, key.key, Date.now()))?.providerScopes
  ).toEqual(["claude"]);
});
