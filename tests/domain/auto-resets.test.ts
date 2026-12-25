import type { Client } from "@libsql/client";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import { eq } from "drizzle-orm";

import { findProviderAccountById } from "../../src/db/repositories/provider-accounts";
import {
  listAutoResetAccounts,
  startResetSpend,
} from "../../src/db/repositories/reset-spends";
import { providerAccounts } from "../../src/db/schema";
import { createAutoResets } from "../../src/domain/providers/auto-resets";
import {
  expireProviderAccountTracking,
  listProviderAccountQuotas,
  recordProviderAccountLiveLimits,
  setAccountSnapshotStore,
} from "../../src/domain/providers/provider-account-tracking";
import { createResetDatabase } from "../helpers/reset-database";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

type Limits = {
  weekPercent: number;
  weekResetsIn: number;
  resetExpiresIn: number;
};
const FULL: Limits = {
  weekPercent: 100,
  weekResetsIn: 2 * DAY,
  resetExpiresIn: 20 * DAY,
};
const EXPIRING: Limits = {
  weekPercent: 40,
  weekResetsIn: 2 * DAY,
  resetExpiresIn: HOUR,
};

describe("automatic resets", () => {
  const originalFetch = globalThis.fetch;
  let fixture: Awaited<ReturnType<typeof createResetDatabase>>;
  let startedAt: number;
  let limits: Limits;
  let spends: number;
  let reads: number;
  let duringRead: (() => Promise<unknown>) | null;
  let scheduled: (() => void)[];
  let mocks: ReturnType<typeof spyOn>[];

  const at = (offsetMs: number) =>
    setSystemTime(new Date(startedAt + offsetMs));
  const iso = (offsetMs: number) =>
    new Date(startedAt + offsetMs).toISOString();

  const answer = (path: string) => {
    if (path.endsWith("/consume")) {
      spends++;
      return { code: "reset", windows_reset: 2 };
    }
    if (path.endsWith("/reset_rate_limits")) {
      spends++;
      return { result: "reset", resets_left: 1, cleared: ["seven_day"] };
    }
    if (path.endsWith("/rate-limit-reset-credits"))
      return {
        available_count: 2,
        credits: ["credit_fake_a", "credit_fake_b"].map((id) => ({
          id,
          status: "available",
          reset_type: "codex_rate_limits",
          expires_at: iso(limits.resetExpiresIn),
        })),
      };
    if (path.endsWith("/wham/usage")) {
      reads++;
      return {
        rate_limit: {
          allowed: limits.weekPercent < 100,
          limit_reached: limits.weekPercent >= 100,
          primary_window: {
            used_percent: limits.weekPercent,
            limit_window_seconds: 604_800,
            reset_at: Math.round((startedAt + limits.weekResetsIn) / 1000),
          },
        },
        rate_limit_reached_type: null,
      };
    }
    if (path === "/api/oauth/usage") {
      reads++;
      return {
        seven_day: {
          utilization: limits.weekPercent,
          resets_at: iso(limits.weekResetsIn),
        },
        cedar_ember: {
          eligible: true,
          next_grant_id: "grant_fake",
          grants: [
            {
              id: "grant_fake",
              resets_left: 2,
              ends_at: iso(limits.resetExpiresIn),
              clears: ["five_hour", "seven_day"],
              usable_now: true,
              use_requires_limit: false,
              blocking: [],
            },
          ],
        },
      };
    }
    return {};
  };

  const poll = async (id: string) => {
    const account = await findProviderAccountById(fixture.database, id);
    if (!account) throw new Error("account missing");
    expireProviderAccountTracking(id);
    await listProviderAccountQuotas(fixture.database, [account]);
    await Bun.sleep(0);
  };

  const addAccount = async (
    provider: "codex" | "claude",
    autoUseResets = true
  ) => {
    const id = crypto.randomUUID();
    await fixture.database.insert(providerAccounts).values({
      id,
      provider,
      autoUseResets,
      accessToken: `fake-access-${id}`,
      refreshToken: "fake-refresh",
      expiresAt: startedAt + 30 * DAY,
      metadataJson: JSON.stringify(
        provider === "codex"
          ? { provider, chatgptAccountId: null, email: null }
          : {
              provider,
              organizationUuid: "00000000-0000-4000-8000-000000000001",
            }
      ),
      createdAt: startedAt,
      updatedAt: startedAt,
    });
    await poll(id);
    return id;
  };

  beforeEach(async () => {
    fixture = await createResetDatabase();
    setAccountSnapshotStore(null);
    startedAt = Date.now();
    at(0);
    limits = FULL;
    spends = 0;
    reads = 0;
    duringRead = null;
    scheduled = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith("/usage")) await duringRead?.();
      return Response.json(answer(pathname));
    }) as typeof fetch;
    mocks = [
      spyOn(console, "info").mockImplementation(() => undefined),
      spyOn(console, "warn").mockImplementation(() => undefined),
      // Holds the confirming read after a spend until a test runs it.
      spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => {
        scheduled.push(run);
        return { unref: () => undefined };
      }) as unknown as typeof setTimeout),
    ];
  });

  afterEach(async () => {
    for (const mock of mocks) mock.mockRestore();
    globalThis.fetch = originalFetch;
    setSystemTime();
    await fixture.close();
  });

  test.each<["codex" | "claude", string, Limits, number]>([
    ["codex", "the weekly limit is full", FULL, 1],
    ["claude", "the weekly limit is full", FULL, 1],
    ["claude", "the reset is about to expire", EXPIRING, 1],
    [
      "codex",
      "the reset is about to expire but Codex would refuse it",
      EXPIRING,
      0,
    ],
    [
      "codex",
      "a reset about to expire can clear a limit that ends soon",
      { ...FULL, weekResetsIn: 5 * HOUR, resetExpiresIn: HOUR },
      1,
    ],
    [
      "codex",
      "the full limit clears by itself within hours",
      { ...FULL, weekResetsIn: 5 * HOUR },
      0,
    ],
    [
      "claude",
      "nothing is full or expiring",
      { ...EXPIRING, resetExpiresIn: 3 * HOUR },
      0,
    ],
    [
      "claude",
      "an expiring reset has nothing to clear",
      { ...EXPIRING, weekPercent: 0 },
      0,
    ],
  ])("%s, %s", async (provider, _when, state, expected) => {
    limits = state;
    await addAccount(provider);
    await createAutoResets(fixture.database)();
    expect(spends).toBe(expected);
  });

  test("an account that didn't opt in is left alone", async () => {
    await addAccount("codex", false);
    await createAutoResets(fixture.database)();
    expect(spends).toBe(0);
  });

  test.each(["codex", "claude"] as const)(
    "%s: processes sharing the database spend once an hour at most, even while the limit still looks full",
    async (provider) => {
      const id = await addAccount(provider);
      const processes = [fixture.database, fixture.contender].map(
        createAutoResets
      );
      await Promise.all(processes.map((check) => check()));
      expect(spends).toBe(1);
      for (const minutes of [1, 12, 30, 58]) {
        at(minutes * MINUTE);
        await poll(id);
        for (const check of processes) await check();
      }
      expect(spends).toBe(1);
      at(75 * MINUTE);
      await poll(id);
      await Promise.all(processes.map((check) => check()));
      expect(spends).toBe(2);
    }
  );

  test("an automatic Claude spend is never followed by a read", async () => {
    await addAccount("claude");
    const before = reads;
    await createAutoResets(fixture.database)();
    for (const run of scheduled) run();
    await Bun.sleep(0);
    expect(spends).toBe(1);
    expect(reads).toBe(before);
  });

  test.each<[string, Partial<typeof providerAccounts.$inferInsert>]>([
    ["opted out", { autoUseResets: false }],
    ["was disabled", { enabled: false }],
    ["needs a new sign-in", { lastRefreshStatus: "reauthorize" }],
  ])("an account that %s is left alone", async (_what, change) => {
    const id = await addAccount("codex");
    const before = reads;
    const apply = () =>
      fixture.contender
        .update(providerAccounts)
        .set(change)
        .where(eq(providerAccounts.id, id));
    duringRead = apply;
    await createAutoResets(fixture.database)();
    expect(spends).toBe(0);
    expect(reads).toBe(before + 1);
    // Known from the start, not even the limits are read.
    await createAutoResets(fixture.database)();
    expect(reads).toBe(before + 1);
  });

  test("a recent spend by another process stops the Codex read too", async () => {
    const providerAccountId = await addAccount("codex");
    const before = reads;
    await startResetSpend(
      fixture.contender,
      { provider: "codex", providerAccountId, itemId: "credit_fake_a" },
      startedAt
    );
    at(20 * MINUTE);
    await createAutoResets(fixture.database)();
    expect(spends).toBe(0);
    expect(reads).toBe(before);
  });

  test("a spend whose outcome is unknown is only repeated once a later read still offers the reset", async () => {
    limits = { ...EXPIRING, resetExpiresIn: 20 * HOUR };
    const providerAccountId = await addAccount("claude");
    at(10 * HOUR);
    await startResetSpend(
      fixture.contender,
      { provider: "claude", providerAccountId, itemId: "grant_fake" },
      startedAt
    );
    // The first check gives up on that spend, the second is over an hour later.
    for (const hours of [18.1, 19.2]) {
      at(hours * HOUR);
      await createAutoResets(fixture.database)();
    }
    expect(spends).toBe(0);
    await poll(providerAccountId);
    await createAutoResets(fixture.database)();
    expect(spends).toBe(1);
  });

  test("Codex limits that cleared since the last read are read again first", async () => {
    await addAccount("codex");
    limits = { ...FULL, weekPercent: 3 };
    at(HOUR);
    await createAutoResets(fixture.database)();
    expect(spends).toBe(0);
  });

  test("a Claude reset learned of long ago is used before it expires, without another read", async () => {
    limits = { ...EXPIRING, resetExpiresIn: 20 * HOUR };
    await addAccount("claude");
    const before = reads;
    const check = createAutoResets(fixture.database);
    at(17 * HOUR);
    await check();
    expect(spends).toBe(0);
    at(19 * HOUR);
    await check();
    expect(spends).toBe(1);
    expect(reads).toBe(before);
  });

  test("an old Claude reading of a full limit doesn't spend a reset", async () => {
    const id = await addAccount("claude");
    const account = await findProviderAccountById(fixture.database, id);
    if (!account) throw new Error("account missing");
    at(HOUR);
    const respond = (window: "five_hour" | "seven_day", utilization: number) =>
      recordProviderAccountLiveLimits(account, {
        provider: "claude",
        windows: { [window]: { utilization } },
      });
    // Newer traffic that says nothing about the full limit.
    respond("five_hour", 5);
    await createAutoResets(fixture.database)();
    expect(spends).toBe(0);
    respond("seven_day", 100);
    await createAutoResets(fixture.database)();
    expect(spends).toBe(1);
  });

  test("the minute check and the spend record read only the rows they need", async () => {
    const queries: { sql: string; args: unknown[] }[] = [];
    const { $client } = fixture.database as unknown as {
      $client: Client;
    };
    const { execute, batch } = $client;
    $client.execute = ((query: (typeof queries)[number]) => {
      queries.push(query);
      return execute.call($client, query as never);
    }) as typeof execute;
    $client.batch = ((list: typeof queries, mode: never) => {
      queries.push(...list);
      return batch.call($client, list as never, mode);
    }) as typeof batch;
    await listAutoResetAccounts(fixture.database);
    await startResetSpend(
      fixture.database,
      {
        provider: "codex",
        providerAccountId: "none",
        itemId: "none",
        automatic: true,
      },
      0
    );
    const plans: string[] = [];
    for (const { sql, args } of queries.splice(0)) {
      const { rows } = await execute.call($client, {
        sql: `explain query plan ${sql}`,
        args: args as never,
      });
      plans.push(...rows.map((row) => String(row.detail)));
    }
    expect(plans.join("\n")).toContain("provider_accounts_auto_resets_idx");
    expect(plans.join("\n")).toContain("reset_spends_account_idx");
    expect(
      plans.filter((plan) =>
        /^SCAN (provider_accounts|reset_spends)/.test(plan)
      )
    ).toEqual([]);
  });
});
