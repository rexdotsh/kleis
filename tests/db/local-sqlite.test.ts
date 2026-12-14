import { afterEach, beforeEach, expect, test } from "bun:test";
import { migrate } from "drizzle-orm/libsql/migrator";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Database } from "../../src/db";
import { connectDatabase } from "../../src/db/connect";
import {
  listProviderAccounts,
  setPrimaryProviderAccount,
  tryAcquireProviderAccountRefreshLock,
} from "../../src/db/repositories/provider-accounts";
import {
  createReauthLink,
  listProviderAccountsWithReauthLinks,
} from "../../src/db/repositories/reauth-links";
import { providerAccounts } from "../../src/db/schema";

let directory: string;
let database: Database;
let other: Database;
const now = Date.now();

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "kleis-sqlite-"));
  const url = `file:${join(directory, "test.db")}`;
  database = connectDatabase(url, "");
  other = connectDatabase(url, "");
  await migrate(database, { migrationsFolder: "./drizzle/migrations" });
  await database.insert(providerAccounts).values({
    id: "codex",
    provider: "codex",
    accessToken: "fake",
    createdAt: now,
    updatedAt: now,
    expiresAt: now + 60_000,
  });
});

afterEach(async () => {
  database.$client.close();
  other.$client.close();
  await rm(directory, { recursive: true });
});

const acquire = (token: string) =>
  tryAcquireProviderAccountRefreshLock(database, "codex", {
    token,
    now,
    expiresAt: now + 60_000,
  });

test.each([
  [
    "refresh write",
    () => acquire("blocked"),
    { cause: { code: "SQLITE_BUSY" } },
  ],
  [
    "transaction",
    () => setPrimaryProviderAccount(database, "codex", now),
    { code: "SQLITE_BUSY" },
  ],
] as const)(
  "a blocked %s cannot break the next admin account list",
  async (_name, write, error) => {
    const writer = await other.$client.transaction("write");
    try {
      await expect(write()).rejects.toMatchObject(error);
    } finally {
      await writer.rollback();
    }
    const { accounts } = await listProviderAccountsWithReauthLinks(
      database,
      now
    );
    expect(accounts[0]).toMatchObject({
      refreshLockToken: null,
      isPrimary: false,
    });
  }
);

test("after a blocked refresh write, another connection sees the next write", async () => {
  const writer = await other.$client.transaction("write");
  try {
    await expect(acquire("blocked")).rejects.toMatchObject({
      cause: { code: "SQLITE_BUSY" },
    });
  } finally {
    await writer.rollback();
  }
  expect(await acquire("new")).toBe(true);
  const { accounts } = await listProviderAccountsWithReauthLinks(other, now);
  expect(accounts[0]?.refreshLockToken).toBe("new");
});

test("an admin read already queued behind a blocked reauth batch still succeeds", async () => {
  const writer = await other.$client.transaction("write");
  try {
    const write = createReauthLink(
      database,
      { providerAccountId: "codex", token: "fake", expiresAt: now + 60_000 },
      now
    );
    const read = listProviderAccountsWithReauthLinks(database, now);
    await expect(write).rejects.toMatchObject({ code: "SQLITE_BUSY" });
    expect((await read).reauthLinks.size).toBe(0);
  } finally {
    await writer.rollback();
  }
});

test("a refresh can overlap a primary change without losing either write", async () => {
  const [, acquired] = await Promise.all([
    setPrimaryProviderAccount(database, "codex", now),
    acquire("refresh"),
  ]);
  expect(acquired).toBe(true);
  expect((await listProviderAccounts(other))[0]).toMatchObject({
    isPrimary: true,
    refreshLockToken: "refresh",
  });
});

test("using the outer database in a transaction rolls back and releases the queue", async () => {
  await expect(
    database.transaction(async (tx) => {
      await tx.delete(providerAccounts);
      await listProviderAccounts(database);
    })
  ).rejects.toThrow(/use tx/i);
  expect(await listProviderAccounts(database)).toHaveLength(1);
}, 1000);
