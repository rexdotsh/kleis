import { createClient, LibsqlError } from "@libsql/client";
import {
  afterEach,
  beforeEach,
  expect,
  type Mock,
  setSystemTime,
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
  settleProviderAccountRefreshes,
  getRoutableProviderAccount,
  importProviderAccount,
  refreshProviderAccount,
  refreshProviderAccountAfterAuthFailure,
} from "../../src/domain/providers/provider-service";

const { providerAccounts } = schema;
const id = "codex-account";
const originalFetch = globalThis.fetch;
let client: ReturnType<typeof createClient>;
let database: Database;
let spentTokens: (string | null)[];
let logs: Mock<(...args: unknown[]) => void>[];

const identity = {
  provider: "codex",
  accountId: "fake-workspace",
  metadata: {
    provider: "codex",
    scope: null,
    chatgptAccountId: "fake-workspace",
    email: null,
    chatgptUserId: "fake-user",
  },
} as const;

const connectionReset = () =>
  Object.assign(new TypeError("The socket connection was closed"), {
    code: "ECONNRESET",
  });

// Runs `fault` in place of each write that stores rotated tokens; it returns
// true once the database works again.
const onTokenWrite = (
  fault: (commit: () => Promise<unknown>, attempt: number) => Promise<boolean>
) => {
  const execute = client.execute.bind(client) as (
    statement: unknown
  ) => ReturnType<typeof client.execute>;
  let attempts = 0;
  client.execute = (async (statement: { sql: string; args: unknown[] }) => {
    if (
      statement.sql.startsWith("update") &&
      statement.args.includes("new-access")
    ) {
      attempts++;
      if (!(await fault(() => execute(statement), attempts))) {
        throw connectionReset();
      }
    }
    return execute(statement);
  }) as typeof client.execute;
};

const forceRefresh = () =>
  refreshProviderAccount(database, id, Date.now(), { force: true });

beforeEach(async () => {
  logs = [
    spyOn(console, "warn").mockImplementation(() => undefined),
    spyOn(console, "info").mockImplementation(() => undefined),
  ];
  client = createClient({ url: ":memory:" });
  database = drizzle(client, { schema });
  await migrate(database, { migrationsFolder: "./drizzle/migrations" });
  const now = Date.now();
  await database.insert(providerAccounts).values({
    id,
    provider: identity.provider,
    accountId: identity.accountId,
    metadataJson: JSON.stringify(identity.metadata),
    isPrimary: true,
    accessToken: "old-access",
    refreshToken: "old-refresh",
    expiresAt: now + 3_600_000,
    createdAt: now,
    updatedAt: now,
  });
  spentTokens = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    spentTokens.push(
      new URLSearchParams(String(init?.body)).get("refresh_token")
    );
    return Response.json({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 864_000,
    });
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  await settleProviderAccountRefreshes();
  setSystemTime();
  globalThis.fetch = originalFetch;
  client.close();
  for (const log of logs) {
    log.mockRestore();
  }
});

test.each([
  [
    "committed but lost its response",
    async (commit: () => Promise<unknown>, attempt: number) => {
      if (attempt === 1) {
        await commit();
        return false;
      }
      return true;
    },
  ],
  [
    "failed twice",
    (_commit: () => Promise<unknown>, attempt: number) =>
      Promise.resolve(attempt > 2),
  ],
  [
    "failed until another instance took over the lock and was refused",
    async (_commit: () => Promise<unknown>, attempt: number) => {
      await database.update(providerAccounts).set({
        refreshLockToken: "other-instance",
        refreshLockExpiresAt: Date.now() + 45_000,
        lastRefreshStatus: "reauthorize",
      });
      return attempt > 1;
    },
  ],
])(
  "rotated tokens are used and saved when the write %s",
  async (_name, fault) => {
    onTokenWrite(fault);

    expect(await forceRefresh()).toMatchObject({ accessToken: "new-access" });
    expect(
      await getRoutableProviderAccount(database, "codex", Date.now())
    ).toMatchObject({ accessToken: "new-access" });
    await forceRefresh();
    await settleProviderAccountRefreshes();

    expect(await findProviderAccountById(database, id)).toMatchObject({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      lastRefreshStatus: "success",
    });
    expect(spentTokens.filter((token) => token === "old-refresh")).toHaveLength(
      1
    );
  }
);

test("tokens that can't be saved flag the account and are not refreshed again", async () => {
  onTokenWrite((_commit, attempt) => {
    if (attempt === 2) {
      setSystemTime(Date.now() + 11 * 60_000);
    }
    return Promise.resolve(false);
  });

  await forceRefresh();
  await settleProviderAccountRefreshes();

  expect(await findProviderAccountById(database, id)).toMatchObject({
    refreshToken: "old-refresh",
    lastRefreshStatus: "reauthorize",
    refreshLockToken: null,
  });
  await expect(forceRefresh()).rejects.toThrow("needs reauthorization");
  expect(spentTokens).toEqual(["old-refresh"]);
});

const storeNewerTokens = () =>
  database.update(providerAccounts).set({
    accessToken: "newer-access",
    refreshToken: "newer-refresh",
    lastRefreshStatus: "success",
  });

test.each([
  [
    "the database rejects the write",
    () =>
      onTokenWrite(async () => {
        await storeNewerTokens();
        throw new LibsqlError("rejected", "SQLITE_CONSTRAINT");
      }),
  ],
  [
    "upstream refuses the spent token",
    () => {
      globalThis.fetch = (async () => {
        await storeNewerTokens();
        return Response.json(
          { error: { code: "refresh_token_reused" } },
          { status: 400 }
        );
      }) as unknown as typeof fetch;
    },
  ],
])(
  "a failed refresh keeps newer stored tokens when %s",
  async (_name, arrange) => {
    arrange();

    expect(await forceRefresh()).toMatchObject({ accessToken: "newer-access" });
    expect(await findProviderAccountById(database, id)).toMatchObject({
      accessToken: "newer-access",
      refreshToken: "newer-refresh",
      lastRefreshStatus: "success",
    });
  }
);

test("a transient failure doesn't clear another instance's reauthorize for the same tokens", async () => {
  let requests = 0;
  globalThis.fetch = (async () => {
    requests++;
    await database
      .update(providerAccounts)
      .set({ lastRefreshStatus: "reauthorize" });
    return new Response("unavailable", { status: 503 });
  }) as unknown as typeof fetch;

  await expect(forceRefresh()).rejects.toThrow("HTTP 503");
  await expect(forceRefresh()).rejects.toThrow("needs reauthorization");
  expect(requests).toBe(1);
});

test("a stalled database doesn't hold up a refresh that gave up", async () => {
  onTokenWrite((_commit, attempt) =>
    attempt === 1
      ? Promise.resolve(false)
      : Promise.reject(new LibsqlError("rejected", "SQLITE_CONSTRAINT"))
  );
  await forceRefresh();
  const execute = client.execute.bind(client) as (
    statement: unknown
  ) => ReturnType<typeof client.execute>;
  client.execute = ((statement: { sql: string; args: unknown[] }) =>
    statement.sql.startsWith("update") && !statement.args.includes("new-access")
      ? new Promise(() => undefined)
      : execute(statement)) as typeof client.execute;

  await Bun.sleep(1000);
  expect(
    await getRoutableProviderAccount(database, "codex", Date.now())
  ).toMatchObject({ accessToken: "old-access" });
  await settleProviderAccountRefreshes();
}, 15_000);

const signedIn = () => ({
  ...identity,
  accessToken: "signed-in-access",
  refreshToken: "signed-in-refresh",
  expiresAt: Date.now() + 864_000_000,
});

test.each([
  [
    "a reauthorization",
    () =>
      replaceProviderAccountCredentials(database, id, {
        ...signedIn(),
        now: Date.now(),
      }),
  ],
  [
    "an import",
    () => importProviderAccount(database, "codex", signedIn(), Date.now()),
  ],
])(
  "credentials from %s replace tokens that are still being saved",
  async (_name, signIn) => {
    let databaseWorks = false;
    onTokenWrite(() => Promise.resolve(databaseWorks));
    await forceRefresh();

    await signIn();
    try {
      for (const account of [
        await getRoutableProviderAccount(database, "codex", Date.now()),
        await refreshProviderAccount(database, id, Date.now()),
        await refreshProviderAccountAfterAuthFailure(
          database,
          id,
          "new-access"
        ),
      ]) {
        expect(account).toMatchObject({ accessToken: "signed-in-access" });
      }
    } finally {
      databaseWorks = true;
    }
    await settleProviderAccountRefreshes();
    expect(await findProviderAccountById(database, id)).toMatchObject({
      refreshToken: "signed-in-refresh",
      lastRefreshStatus: "success",
    });
  }
);

test("unsaved tokens are not used for another account with the same refresh token", async () => {
  const other = await importProviderAccount(
    database,
    "codex",
    {
      ...signedIn(),
      accountId: "other-workspace",
      metadata: { ...identity.metadata, chatgptAccountId: "other-workspace" },
      accessToken: "other-access",
      refreshToken: "old-refresh",
    },
    Date.now()
  );
  let databaseWorks = false;
  onTokenWrite(() => Promise.resolve(databaseWorks));
  await forceRefresh();

  try {
    expect(
      await getRoutableProviderAccount(database, "codex", Date.now(), {
        allowedAccountIds: [other.id],
      })
    ).toMatchObject({
      id: other.id,
      accessToken: "other-access",
      accountId: "other-workspace",
    });
  } finally {
    databaseWorks = true;
  }
});
