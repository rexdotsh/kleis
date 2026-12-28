import { createClient } from "@libsql/client";
import {
  afterEach,
  beforeEach,
  expect,
  type Mock,
  spyOn,
  test,
} from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import type { Database } from "../../src/db";
import {
  findProviderAccountById,
  replaceProviderAccountCredentials,
} from "../../src/db/repositories/provider-accounts";
import * as schema from "../../src/db/schema";
import {
  importProviderAccount,
  refreshProviderAccount,
} from "../../src/domain/providers/provider-service";

const id = "codex-account";
const metadata = {
  provider: "codex",
  scope: null,
  chatgptAccountId: "fake-workspace",
  email: null,
  chatgptUserId: "fake-user",
} as const;
const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;
let client: ReturnType<typeof createClient>;
let database: Database;
let spentTokens: (string | null)[];
let warn: Mock<typeof console.warn>;
let timeout: Mock<typeof setTimeout>;

const refresh = () =>
  refreshProviderAccount(database, id, Date.now(), { force: true });

const storeNewerTokens = () =>
  replaceProviderAccountCredentials(database, id, {
    provider: "codex",
    accountId: "fake-workspace",
    accessToken: "signed-in-access",
    refreshToken: "signed-in-refresh",
    expiresAt: Date.now() + 864_000_000,
    metadata,
    now: Date.now(),
  });

// Drops the connection on the first `drops` writes of the rotated tokens,
// after running `beforeDrop`.
const dropTokenWrites = (
  drops: number,
  beforeDrop: (commit: () => Promise<unknown>) => Promise<unknown>
) => {
  const execute = client.execute.bind(client) as (
    statement: unknown
  ) => ReturnType<typeof client.execute>;
  let remaining = drops;
  client.execute = (async (statement: { sql: string; args: unknown[] }) => {
    if (
      remaining > 0 &&
      statement.sql.startsWith("update") &&
      statement.args.includes("new-access")
    ) {
      remaining--;
      await beforeDrop(() => execute(statement));
      throw Object.assign(new TypeError("ECONNRESET: The socket closed"), {
        code: "ECONNRESET",
      });
    }
    return execute(statement);
  }) as typeof client.execute;
};

beforeEach(async () => {
  warn = spyOn(console, "warn").mockImplementation(() => undefined);
  // Skips the wait between attempts.
  timeout = spyOn(globalThis, "setTimeout").mockImplementation(((
    run: () => void
  ) => originalSetTimeout(run, 0)) as typeof setTimeout);
  client = createClient({ url: ":memory:" });
  database = drizzle(client, { schema });
  await migrate(database, { migrationsFolder: "./drizzle/migrations" });
  const now = Date.now();
  await database.insert(schema.providerAccounts).values({
    id,
    provider: "codex",
    accountId: "fake-workspace",
    metadataJson: JSON.stringify(metadata),
    accessToken: "old-access",
    refreshToken: "old-refresh",
    expiresAt: now + 3_600_000,
    createdAt: now,
    updatedAt: now,
  });
  spentTokens = [];
  globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
    spentTokens.push(
      new URLSearchParams(String(init?.body)).get("refresh_token")
    );
    return Promise.resolve(
      Response.json({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 864_000,
      })
    );
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  timeout.mockRestore();
  warn.mockRestore();
  client.close();
});

test.each([
  ["never reached the database", () => Promise.resolve()],
  [
    "committed but lost its response",
    (commit: () => Promise<unknown>) => commit(),
  ],
])(
  "rotated tokens are kept when the connection drops on a save that %s",
  async (_name, beforeDrop) => {
    dropTokenWrites(1, beforeDrop);

    expect(await refresh()).toMatchObject({ accessToken: "new-access" });
    expect(await findProviderAccountById(database, id)).toMatchObject({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      lastRefreshStatus: "success",
      refreshLockToken: null,
    });
    expect(spentTokens).toEqual(["old-refresh"]);
  }
);

test("a repeated save doesn't overwrite a reauthorization that landed first", async () => {
  dropTokenWrites(1, storeNewerTokens);

  expect(await refresh()).toMatchObject({ accessToken: "signed-in-access" });
  expect(await findProviderAccountById(database, id)).toMatchObject({
    accessToken: "signed-in-access",
    refreshToken: "signed-in-refresh",
    lastRefreshStatus: "success",
  });
  expect(spentTokens).toEqual(["old-refresh"]);
});

test("a repeated save doesn't overwrite an import that kept the same refresh token", async () => {
  globalThis.fetch = (() =>
    Promise.resolve(
      Response.json({
        access_token: "new-access",
        refresh_token: "old-refresh",
        expires_in: 864_000,
      })
    )) as unknown as typeof fetch;
  dropTokenWrites(1, async (commit) => {
    await commit();
    await importProviderAccount(
      database,
      "codex",
      {
        accountId: "fake-workspace",
        accessToken: "imported-access",
        refreshToken: "old-refresh",
        expiresAt: Date.now() + 864_000_000,
        metadata,
      },
      Date.now()
    );
  });

  expect(await refresh()).toMatchObject({ accessToken: "imported-access" });
  expect(await findProviderAccountById(database, id)).toMatchObject({
    accessToken: "imported-access",
    lastRefreshStatus: "success",
  });
});

test("tokens that can't be saved flag the account and the spent token isn't sent again", async () => {
  dropTokenWrites(Number.POSITIVE_INFINITY, () => Promise.resolve());

  await expect(refresh()).rejects.toThrow("could not be saved");
  expect(await findProviderAccountById(database, id)).toMatchObject({
    refreshToken: "old-refresh",
    lastRefreshStatus: "reauthorize",
    refreshLockToken: null,
  });
  await expect(refresh()).rejects.toThrow("needs reauthorization");
  expect(spentTokens).toEqual(["old-refresh"]);
});

test("a refused refresh doesn't flag an account that holds newer tokens by then", async () => {
  globalThis.fetch = (async () => {
    // Another instance's save landed while this one held the refresh lock.
    await database.update(schema.providerAccounts).set({
      accessToken: "newer-access",
      refreshToken: "newer-refresh",
      lastRefreshStatus: "success",
    });
    return Response.json(
      { error: { code: "refresh_token_reused" } },
      { status: 400 }
    );
  }) as unknown as typeof fetch;

  await expect(refresh()).rejects.toThrow("refresh_token_reused");
  expect(await findProviderAccountById(database, id)).toMatchObject({
    refreshToken: "newer-refresh",
    lastRefreshStatus: "success",
  });
});
