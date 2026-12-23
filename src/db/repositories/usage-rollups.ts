import { and, eq, getTableColumns, gte, lt, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import type { Database } from "../index";
import {
  requestUsageBuckets,
  usageQuarterHours,
  usageRollupState,
} from "../schema";
import {
  DAY_MS,
  groupByUnindexed,
  QUARTER_HOUR_MS,
  selectCacheRepaidSums,
  selectUsageTotals,
  toUtcDayStart,
} from "./usage-shared";

const STATE_ID = "quarter_hours";

const readRollupState = async (database: Database) => {
  const [state] = await database
    .select()
    .from(usageRollupState)
    .where(eq(usageRollupState.id, STATE_ID));
  return state;
};

const findFirstUsageDay = async (
  database: Database
): Promise<number | null> => {
  const [first] = await database
    .select({ bucketStart: requestUsageBuckets.bucketStart })
    .from(requestUsageBuckets)
    .where(gte(requestUsageBuckets.bucketStart, 0))
    .orderBy(requestUsageBuckets.bucketStart)
    .limit(1);
  return first ? toUtcDayStart(first.bucketStart) : null;
};

const minutesByQuarterHour = (dayStart: number, dayEnd: number): SQL => {
  const minutes = requestUsageBuckets;
  // libSQL binds the bucket size as a REAL, so division needs an explicit
  // integer truncation before multiplying back to a bucket boundary.
  const quarterHour = sql`cast(${minutes.bucketStart} / ${QUARTER_HOUR_MS} as integer) * ${QUARTER_HOUR_MS}`;
  const sums: Record<
    keyof typeof usageQuarterHours.$inferSelect,
    SQL | SQLiteColumn
  > = {
    bucketStart: quarterHour,
    apiKeyId: minutes.apiKeyId,
    providerAccountId: minutes.providerAccountId,
    provider: minutes.provider,
    endpoint: minutes.endpoint,
    model: minutes.model,
    ...selectUsageTotals(minutes),
    ...selectCacheRepaidSums,
    cacheRepaidTokens: sql`sum(${minutes.cacheRepaidTokens})`,
  };
  const fields = Object.keys(
    getTableColumns(usageQuarterHours)
  ) as (keyof typeof sums)[];
  return sql`
    select ${sql.join(
      fields.map((field) => sums[field]),
      sql`, `
    )}
    from ${minutes}
    where ${minutes.bucketStart} >= ${dayStart} and ${minutes.bucketStart} < ${dayEnd}
    group by ${quarterHour}, ${groupByUnindexed(minutes.apiKeyId)},
      ${groupByUnindexed(minutes.providerAccountId)},
      ${minutes.provider}, ${minutes.endpoint}, ${minutes.model}
  `;
};

// Makes every quarter hour the sum of its minutes, including usage written by
// servers that only knew the minute table. Correct once those have stopped:
// each day is replaced in one transaction, and later usage adds to both tables.
//
// Every run starts a day before the last one ended, which repairs the gap left
// by rolling back to such a server for a while.
export const recomputeQuarterHours = async (
  database: Database,
  now: number,
  signal?: AbortSignal
): Promise<{ days: number; completed: boolean }> => {
  const today = toUtcDayStart(now);
  const state = await readRollupState(database);
  const firstDay = state
    ? state.recomputedThrough - DAY_MS
    : ((await findFirstUsageDay(database)) ?? today);

  let days = 0;
  for (let day = Math.min(firstDay, today); day <= today; day += DAY_MS) {
    if (signal?.aborted) {
      return { days, completed: false };
    }
    const progress = {
      recomputedThrough: day,
      ...(day === today ? { completedAt: now } : {}),
    };
    await database.batch([
      database
        .delete(usageQuarterHours)
        .where(
          and(
            gte(usageQuarterHours.bucketStart, day),
            lt(usageQuarterHours.bucketStart, day + DAY_MS)
          )
        ),
      database
        .insert(usageQuarterHours)
        .select(minutesByQuarterHour(day, day + DAY_MS)),
      database
        .insert(usageRollupState)
        .values({ id: STATE_ID, ...progress })
        .onConflictDoUpdate({ target: usageRollupState.id, set: progress }),
    ]);
    days += 1;
  }
  return { days, completed: true };
};
