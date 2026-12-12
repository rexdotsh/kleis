import { createClient } from "@libsql/client";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import type { Database } from "../../src/db";
import { findProviderAccountById } from "../../src/db/repositories/provider-accounts";
import * as schema from "../../src/db/schema";
import {
  completeProviderOAuth,
  refreshProviderAccount,
  refreshProviderAccountAfterAuthFailure,
  startProviderOAuth,
} from "../../src/domain/providers/provider-service";

const originalFetch = globalThis.fetch;
let client: ReturnType<typeof createClient>;
let database: Database;

beforeEach(async () => {
  client = createClient({ url: ":memory:" });
  database = drizzle(client, { schema });
  await migrate(database, { migrationsFolder: "./drizzle/migrations" });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  client.close();
});

test("Claude reauthorization rejects a different or unverified known user/organization", async () => {
  const id = crypto.randomUUID();
  const metadata = {
    provider: "claude",
    accountUuid: "user-a",
    organizationUuid: "org-a",
  };
  const now = Date.now();
  await database.insert(schema.providerAccounts).values({
    id,
    provider: "claude",
    label: "Selected account",
    isPrimary: true,
    enabled: false,
    accessToken: "selected-access",
    refreshToken: "selected-refresh",
    expiresAt: now + 3_600_000,
    metadataJson: JSON.stringify(metadata),
    createdAt: now,
    updatedAt: now,
  });
  await database.insert(schema.apiKeys).values({
    id: "pinned-key",
    key: "kleis_fake_pinned_key",
    accountScopeJson: JSON.stringify([id]),
    createdAt: now,
  });

  for (const variant of [
    { account: { uuid: "user-b" }, organization: { uuid: "org-a" } },
    { account: { uuid: "user-a" }, organization: { uuid: "org-b" } },
    { account: { uuid: "user-a" } },
    {},
    { legacy: true, account: { uuid: "user-b" } },
  ]) {
    await database
      .update(schema.providerAccounts)
      .set({
        accountId: variant.legacy ? "user-a" : null,
        metadataJson: variant.legacy ? null : JSON.stringify(metadata),
      })
      .where(eq(schema.providerAccounts.id, id));
    const before = await findProviderAccountById(database, id);
    const started = await startProviderOAuth(
      database,
      "claude",
      { options: { replaceAccountId: id } },
      Date.now()
    );
    globalThis.fetch = (async () =>
      Response.json({
        access_token: "different-access",
        refresh_token: "different-refresh",
        expires_in: 365 * 86_400,
        ...variant,
      })) as typeof fetch;

    await expect(
      completeProviderOAuth(
        database,
        "claude",
        { state: started.state, code: "auth-code" },
        Date.now()
      )
    ).rejects.toThrow("identity does not match the selected account");
    expect(await findProviderAccountById(database, id)).toEqual(before);
    expect((await database.query.apiKeys.findFirst())?.accountScopeJson).toBe(
      JSON.stringify([id])
    );
  }

  await database
    .update(schema.providerAccounts)
    .set({ accountId: null, metadataJson: JSON.stringify(metadata) })
    .where(eq(schema.providerAccounts.id, id));
  const started = await startProviderOAuth(
    database,
    "claude",
    { options: { replaceAccountId: id } },
    Date.now()
  );
  globalThis.fetch = (async () =>
    Response.json({
      access_token: "same-identity-access",
      refresh_token: "same-identity-refresh",
      expires_in: 365 * 86_400,
      account: { uuid: "user-a" },
      organization: { uuid: "org-a" },
    })) as typeof fetch;
  expect(
    await completeProviderOAuth(
      database,
      "claude",
      { state: started.state, code: "auth-code" },
      Date.now()
    )
  ).toMatchObject({
    id,
    accountId: null,
    label: "Selected account",
    isPrimary: true,
    enabled: false,
    accessToken: "same-identity-access",
    refreshToken: null,
  });
});

test("Codex sign-in preserves a UTF-8 email from JWT claims", async () => {
  const email = "þóra@example.test";
  const payload = Buffer.from(JSON.stringify({ email })).toString("base64url");
  globalThis.fetch = (async () =>
    Response.json({
      access_token: `header.${payload}.signature`,
      refresh_token: "fake-refresh",
    })) as typeof fetch;

  const { state } = await startProviderOAuth(database, "codex", {}, Date.now());
  const account = await completeProviderOAuth(
    database,
    "codex",
    { state, code: "fake-code" },
    Date.now()
  );
  expect(account.metadata?.email).toBe(email);
});

test("Codex persists rotated credentials with a short usable expiry when expires_in is unusable", async () => {
  const id = crypto.randomUUID();
  const now = Date.now();
  await database.insert(schema.providerAccounts).values({
    id,
    provider: "codex",
    accessToken: "old-access",
    refreshToken: "old-refresh",
    expiresAt: now - 1,
    createdAt: now,
    updatedAt: now,
  });

  for (const expiresIn of [0, -1, "soon", 1e308]) {
    const rotated = crypto.randomUUID();
    globalThis.fetch = (async () =>
      Response.json({
        access_token: "rotated-access",
        refresh_token: rotated,
        expires_in: expiresIn,
      })) as typeof fetch;

    const before = Date.now();
    await refreshProviderAccount(database, id, before, { force: true });
    const persisted = await findProviderAccountById(database, id);
    expect(persisted).toMatchObject({
      accessToken: "rotated-access",
      refreshToken: rotated,
      lastRefreshStatus: "success",
      refreshLockToken: null,
    });
    expect(persisted?.expiresAt).toBeGreaterThan(before);
    expect(persisted?.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
  }
});

test("permanent Codex OAuth failures retain sanitized diagnostics and block subsequent refreshes", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    for (const [code, error] of [
      ["invalid_grant", "invalid_grant"],
      ["refresh_token_expired", { code: "refresh_token_expired" }],
      ["refresh_token_reused", { code: "refresh_token_reused" }],
      ["refresh_token_invalidated", { code: "refresh_token_invalidated" }],
    ] as const) {
      const id = crypto.randomUUID();
      const now = Date.now();
      await database.insert(schema.providerAccounts).values({
        id,
        provider: "codex",
        accessToken: "old-access",
        refreshToken: "old-refresh",
        expiresAt: now - 1,
        createdAt: now,
        updatedAt: now,
      });
      let calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return Response.json(
          { error, error_description: "private-refresh-token" },
          { status: 400 }
        );
      }) as typeof fetch;

      await expect(
        refreshProviderAccount(database, id, Date.now())
      ).rejects.toThrow(code);
      expect(await findProviderAccountById(database, id)).toMatchObject({
        refreshToken: "old-refresh",
        lastRefreshStatus: "reauthorize",
        refreshLockToken: null,
      });
      await expect(
        refreshProviderAccount(database, id, Date.now(), { force: true })
      ).rejects.toThrow("needs reauthorization");
      await expect(
        refreshProviderAccountAfterAuthFailure(database, id, "old-access")
      ).rejects.toThrow("needs reauthorization");
      expect(calls).toBe(1);
      const line = String(warn.mock.calls.at(-1)?.[0]);
      expect(JSON.parse(line)).toMatchObject({
        event: "provider_oauth_refresh_failed",
        status: 400,
        errorCode: code,
        classification: "reauthorize",
      });
      expect(line).not.toContain("private-refresh-token");
    }
  } finally {
    warn.mockRestore();
  }
});

test("transient HTTP refresh failures with permanent-looking codes can recover on retry", async () => {
  for (const status of [429, 503, 408]) {
    const id = crypto.randomUUID();
    const now = Date.now();
    await database.insert(schema.providerAccounts).values({
      id,
      provider: "codex",
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: now - 1,
      createdAt: now,
      updatedAt: now,
    });
    let attempts = 0;
    globalThis.fetch = (async () => {
      if (attempts++ === 0) {
        return Response.json({ error: { code: "invalid_grant" } }, { status });
      }
      return Response.json({
        access_token: "recovered-access",
        refresh_token: "recovered-refresh",
        expires_in: 3600,
      });
    }) as typeof fetch;

    await expect(
      refreshProviderAccount(database, id, Date.now())
    ).rejects.toThrow(`HTTP ${status}`);
    expect(
      await refreshProviderAccount(database, id, Date.now(), { force: true })
    ).toMatchObject({
      accessToken: "recovered-access",
      refreshToken: "recovered-refresh",
      lastRefreshStatus: "success",
    });
    expect(await findProviderAccountById(database, id)).toMatchObject({
      refreshToken: "recovered-refresh",
      refreshLockToken: null,
    });
  }
});

test("invalid callbacks leave either provider's OAuth flow usable exactly once", async () => {
  for (const provider of ["claude", "codex"] as const) {
    const { state } = await startProviderOAuth(
      database,
      provider,
      {},
      Date.now()
    );
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return Response.json({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 365 * 86_400,
      });
    }) as typeof fetch;

    for (const [code, reason] of [
      ["https://example.com/?code=code&state=wrong", "callback state mismatch"],
      [
        `https://example.com/?error=access_denied&state=${state}`,
        "requires an authorization code",
      ],
      [`#${state}`, "requires an authorization code"],
    ] as const) {
      await expect(
        completeProviderOAuth(database, provider, { state, code }, Date.now())
      ).rejects.toThrow(reason);
    }
    expect(calls).toBe(0);
    const code =
      provider === "codex"
        ? `https://example.com/?code=code&state=${state}`
        : `code#${state}`;
    const input = { state, code };
    expect(
      await completeProviderOAuth(database, provider, input, Date.now())
    ).toMatchObject({ accessToken: "new-access" });
    await expect(
      completeProviderOAuth(database, provider, input, Date.now())
    ).rejects.toThrow("missing or expired");
    expect(calls).toBe(1);
  }
});
