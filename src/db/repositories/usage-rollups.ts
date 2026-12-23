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
  planUsageRanges,
  QUARTER_HOUR_MS,
  toQuarterHourStart,
  toUsageBucketStart,
  toUtcDayStart,
  usage,
  usageBucketOf,
  usageRows,
  type UsageRange,
  type UsageWindow,
} from "./usage-ranges";
import {
  cacheRepaidSums,
  groupByUnindexed,
  usageGroupsQuery,
  usageTotals,
  type UsageGroup,
} from "./usage-shared";

// The first minute in the window whose usage isn't all in its quarter hour.
const findMissingMinute = async (
  database: Database,
  { from, until }: UsageWindow
): Promise<number | null> => {
  const [missing] = await database
    .select({ bucketStart: requestUsageBuckets.bucketStart })
    .from(requestUsageBuckets)
    .where(
      and(
        gte(requestUsageBuckets.bucketStart, toUsageBucketStart(from)),
        until === undefined
          ? undefined
          : lt(requestUsageBuckets.bucketStart, until),
        isMissingFromQuarterHours(requestUsageBuckets)
      )
    )
    .orderBy(requestUsageBuckets.bucketStart)
    .limit(1);
  return missing?.bucketStart ?? null;
};

// Whether quarter hours can stand in for the minutes of this window. Usage that
// an older server adds after this lookup shows up at the next one.
export const hasQuarterHours = async (
  database: Database,
  window: UsageWindow
): Promise<boolean> => (await findMissingMinute(database, window)) === null;

export const resolveUsageRanges = async (
  database: Database,
  window: UsageWindow
): Promise<UsageRange[]> =>
  planUsageRanges(window, await hasQuarterHours(database, window));

export const listUsageGroups = async (
  database: Database,
  sinceMs: number
): Promise<UsageGroup[]> =>
  usageGroupsQuery(
    database,
    await resolveUsageRanges(database, { from: sinceMs })
  );

const minutesByQuarterHour = (start: number, end: number): SQL => {
  const quarterHour = usageBucketOf(QUARTER_HOUR_MS);
  const values: Record<
    keyof typeof usageQuarterHours.$inferSelect,
    SQL | SQLiteColumn
  > = {
    bucketStart: quarterHour,
    apiKeyId: usage.apiKeyId,
    providerAccountId: usage.providerAccountId,
    provider: usage.provider,
    endpoint: usage.endpoint,
    model: usage.model,
    ...usageTotals,
    ...cacheRepaidSums,
    cacheRepaidTokens: sql`sum(${usage.cacheRepaidTokens})`,
  };
  const fields = Object.keys(
    getTableColumns(usageQuarterHours)
  ) as (keyof typeof values)[];
  const minutes = planUsageRanges({ from: start, until: end }, false);
  return sql`
    select ${sql.join(
      fields.map((field) => values[field]),
      sql`, `
    )}
    from ${usageRows(minutes)}
    group by ${quarterHour}, ${groupByUnindexed(usage.apiKeyId)},
      ${groupByUnindexed(usage.providerAccountId)},
      ${usage.provider}, ${usage.endpoint}, ${usage.model}
  `;
};

// Recomputes the quarter hours that miss usage, a UTC day at a time: usage from
// before the table existed, and usage from servers that don't write to it.
//
// A quarter hour equals the sum of its minutes unless one of them is marked as
// missing. Flushes add the same usage to the quarter hour and to the marked
// amount, and a repair makes both match the minutes in one transaction. Any
// other write leaves its minute marked, whenever it happens. Minutes are only
// deleted with their key, which takes its quarter hours along.
export const repairQuarterHours = async (
  database: Database,
  signal?: AbortSignal
): Promise<{ days: number }> => {
  let days = 0;
  let from = 0;
  while (!signal?.aborted) {
    const missing = await findMissingMinute(database, { from });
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
