import {
  and,
  getTableColumns,
  gte,
  lt,
  notInArray,
  sql,
  type SQL,
} from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import type { Database } from "../index";
import {
  apiKeys,
  isMissingFromQuarterHours,
  requestUsageBuckets,
  usageAmount,
  usageQuarterHours,
} from "../schema";
import {
  DAY_MS,
  groupByUnindexed,
  QUARTER_HOUR_MS,
  selectCacheRepaidSums,
  selectUsageTotals,
  toQuarterHourStart,
  toUtcDayStart,
} from "./usage-shared";

// The first minute since `from` whose usage isn't all in its quarter hour.
const findMissingMinute = async (
  database: Database,
  from: number
): Promise<number | null> => {
  const [missing] = await database
    .select({ bucketStart: requestUsageBuckets.bucketStart })
    .from(requestUsageBuckets)
    .where(
      and(
        gte(requestUsageBuckets.bucketStart, from),
        isMissingFromQuarterHours(requestUsageBuckets)
      )
    )
    .orderBy(requestUsageBuckets.bucketStart)
    .limit(1);
  return missing?.bucketStart ?? null;
};

const minutesByQuarterHour = (start: number, end: number): SQL => {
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
    where ${minutes.bucketStart} >= ${start} and ${minutes.bucketStart} < ${end}
    group by ${quarterHour}, ${groupByUnindexed(minutes.apiKeyId)},
      ${groupByUnindexed(minutes.providerAccountId)},
      ${minutes.provider}, ${minutes.endpoint}, ${minutes.model}
  `;
};

// Recomputes the quarter hours that miss usage, a UTC day at a time: usage from
// before the table existed, and usage from servers that don't write to it.
//
// A quarter hour equals the sum of its minutes unless one of them is marked as
// missing. Flushes add the same usage to the quarter hour and to the marked
// amount, and a repair makes both match the minutes in one transaction. Any
// other write leaves its minute marked, whenever it happens.
export const repairQuarterHours = async (
  database: Database,
  signal?: AbortSignal
): Promise<{ days: number }> => {
  let days = 0;
  let from = 0;
  while (!signal?.aborted) {
    const missing = await findMissingMinute(database, from);
    if (missing === null) {
      break;
    }
    const start = toQuarterHourStart(missing);
    const end = toUtcDayStart(missing) + DAY_MS;
    await database.batch([
      // Late streams of permanently deleted keys used to leave minutes behind.
      // A key is saved before its first request, so this never hits a new one.
      database
        .delete(requestUsageBuckets)
        .where(
          and(
            gte(requestUsageBuckets.bucketStart, start),
            lt(requestUsageBuckets.bucketStart, end),
            notInArray(
              requestUsageBuckets.apiKeyId,
              database.select({ id: apiKeys.id }).from(apiKeys)
            )
          )
        ),
      database
        .delete(usageQuarterHours)
        .where(
          and(
            gte(usageQuarterHours.bucketStart, start),
            lt(usageQuarterHours.bucketStart, end)
          )
        ),
      database
        .insert(usageQuarterHours)
        .select(minutesByQuarterHour(start, end)),
      database
        .update(requestUsageBuckets)
        .set({ rolledUpAmount: usageAmount(requestUsageBuckets) })
        .where(
          and(
            gte(requestUsageBuckets.bucketStart, start),
            lt(requestUsageBuckets.bucketStart, end),
            isMissingFromQuarterHours(requestUsageBuckets)
          )
        ),
    ]);
    days += 1;
    from = end;
  }
  return { days };
};
