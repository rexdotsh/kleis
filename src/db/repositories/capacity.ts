import { and, between, desc, eq, inArray, lt, sql } from "drizzle-orm";

import type { Database } from "../index";
import { createLookupCache } from "../lookup-cache";
import { capacitySamples, providerAccounts, providers } from "../schema";

const DAY = 86_400_000;
const SAMPLE_INTERVAL = 30 * 60_000;
export const HISTORY_MS = 3 * DAY;
export const RETENTION_MS = 30 * DAY;
export const sampleBucket = (at: number) => at - (at % SAMPLE_INTERVAL);
export type CapacitySample = typeof capacitySamples.$inferInsert;

export const writeCapacitySamples = async (
  database: Database,
  samples: CapacitySample[],
  pruneAt: number | null
) => {
  const statements = [];
  if (samples.length)
    statements.push(
      database.insert(capacitySamples).values(samples).onConflictDoNothing()
    );
  if (pruneAt !== null)
    statements.push(
      database
        .delete(capacitySamples)
        .where(
          lt(capacitySamples.bucketStart, sampleBucket(pruneAt - RETENTION_MS))
        )
    );
  const [first, ...rest] = statements;
  if (first) await database.batch([first, ...rest]);
};

const enabled = and(
  inArray(providerAccounts.provider, providers),
  eq(providerAccounts.enabled, true)
);
const sameAccount = and(
  eq(capacitySamples.providerAccountId, providerAccounts.id),
  eq(
    capacitySamples.accountIdentity,
    sql`coalesce(${providerAccounts.accountId}, '')`
  )
);

const historyQuery = (database: Database, now: number) => {
  const start = sampleBucket(now - HISTORY_MS);
  // The primary key places the last earlier sample immediately before the
  // range, even if the account went several days without traffic.
  const previous = database
    .select({ bucket: capacitySamples.bucketStart })
    .from(capacitySamples)
    .where(and(sameAccount, lt(capacitySamples.bucketStart, start)))
    .orderBy(desc(capacitySamples.bucketStart))
    .limit(1);
  return database
    .select({
      id: capacitySamples.providerAccountId,
      identity: capacitySamples.accountIdentity,
      at: capacitySamples.observedAt,
      windows: capacitySamples.windows,
    })
    .from(providerAccounts)
    .innerJoin(
      capacitySamples,
      and(
        sameAccount,
        between(
          capacitySamples.bucketStart,
          sql`coalesce((${previous}), ${start})`,
          sampleBucket(now)
        )
      )
    )
    .where(enabled)
    .orderBy(capacitySamples.observedAt);
};

type Samples = Awaited<ReturnType<typeof historyQuery>>;
const history = createLookupCache<Map<string, Samples>>(SAMPLE_INTERVAL);

export const readCapacityHistory = async (database: Database, now: number) => {
  const current = database
    .select({
      id: providerAccounts.id,
      provider: providerAccounts.provider,
      accountId: providerAccounts.accountId,
      expiresAt: providerAccounts.expiresAt,
      lastRefreshStatus: providerAccounts.lastRefreshStatus,
    })
    .from(providerAccounts)
    .where(enabled);
  // Credentials can expire or be rejected while the sample cache is warm.
  let accounts: Awaited<typeof current> | undefined;
  const samples = await history.get(database, "weekly", async () => {
    const [fresh, rows] = await database.batch([
      current,
      historyQuery(database, now),
    ]);
    accounts = fresh;
    const grouped = new Map<string, Samples>();
    for (const row of rows) {
      const key = `${row.id}:${row.identity}`;
      const group = grouped.get(key) ?? [];
      group.push(row);
      grouped.set(key, group);
    }
    return grouped;
  });
  return (accounts ?? (await current)).map((account) => ({
    ...account,
    samples: samples.get(`${account.id}:${account.accountId ?? ""}`) ?? [],
  }));
};
