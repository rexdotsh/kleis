import { and, between, eq, inArray, lt, sql } from "drizzle-orm";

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

const loadHistory = (database: Database, now: number) =>
  database
    .select({
      id: providerAccounts.id,
      provider: providerAccounts.provider,
      accountId: providerAccounts.accountId,
      sample: {
        at: capacitySamples.observedAt,
        windows: capacitySamples.windows,
      },
    })
    .from(providerAccounts)
    .leftJoin(
      capacitySamples,
      and(
        eq(capacitySamples.providerAccountId, providerAccounts.id),
        eq(
          capacitySamples.accountIdentity,
          sql`coalesce(${providerAccounts.accountId}, '')`
        ),
        between(
          capacitySamples.bucketStart,
          sampleBucket(now - HISTORY_MS) - SAMPLE_INTERVAL,
          sampleBucket(now)
        )
      )
    )
    .where(
      and(
        inArray(providerAccounts.provider, providers),
        eq(providerAccounts.enabled, true)
      )
    )
    .orderBy(capacitySamples.observedAt)
    .all();

// Only history is shared between views. The latest reading comes from tracking.
const history =
  createLookupCache<Awaited<ReturnType<typeof loadHistory>>>(SAMPLE_INTERVAL);
export const readCapacityHistory = (database: Database, now: number) =>
  history.get(database, "weekly", () => loadHistory(database, now));
