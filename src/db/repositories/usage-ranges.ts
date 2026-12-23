import {
  and,
  getTableColumns,
  gte,
  lt,
  sql,
  Subquery,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";

import { toNonNegativeInteger } from "../../utils/number";
import { requestUsageBuckets, usageQuarterHours } from "../schema";

const USAGE_BUCKET_MS = 60_000;
export const QUARTER_HOUR_MS = 15 * USAGE_BUCKET_MS;
export const DAY_MS = 86_400_000;

export const toUsageBucketStart = (timestampMs: number): number =>
  timestampMs - (timestampMs % USAGE_BUCKET_MS);

export const toQuarterHourStart = (timestampMs: number): number =>
  timestampMs - (timestampMs % QUARTER_HOUR_MS);

export const toUtcDayStart = (timestampMs: number): number =>
  timestampMs - (timestampMs % DAY_MS);

export type UsageTable = typeof requestUsageBuckets | typeof usageQuarterHours;

// Half-open, from the minute `from` falls in. Without `until` it has no end.
export type UsageWindow = { from: number; until?: number | undefined };

export type UsageRange = UsageWindow & { table: UsageTable };

// Splits a window into ranges that never overlap: whole quarter hours from
// usage_quarter_hours, and the minutes before and after them from
// request_usage_buckets.
export const planUsageRanges = (
  window: UsageWindow,
  useQuarterHours: boolean
): UsageRange[] => {
  const from = toUsageBucketStart(toNonNegativeInteger(window.from));
  const { until } = window;
  const firstQuarter = toQuarterHourStart(from + QUARTER_HOUR_MS - 1);
  const lastQuarterEnd =
    until === undefined ? undefined : toQuarterHourStart(until);
  if (
    !useQuarterHours ||
    (lastQuarterEnd !== undefined && lastQuarterEnd <= firstQuarter)
  ) {
    return [{ table: requestUsageBuckets, from, until }];
  }

  const ranges: UsageRange[] = [
    { table: requestUsageBuckets, from, until: firstQuarter },
    { table: usageQuarterHours, from: firstQuarter, until: lastQuarterEnd },
  ];
  if (lastQuarterEnd !== undefined) {
    ranges.push({ table: requestUsageBuckets, from: lastQuarterEnd, until });
  }
  return ranges.filter(
    (range) => range.until === undefined || range.from < range.until
  );
};

// The columns of usageRows.
export const usage = alias(usageQuarterHours, "usage");

// Rows from before the token columns existed derive their totals from the
// legacy input and cache columns.
const storedTotals = (table: UsageTable) => {
  const inputTotalTokens = sql`coalesce(${table.inputTotalTokens}, ${table.inputTokens} + ${table.cacheReadTokens} + ${table.cacheWriteTokens})`;
  return {
    inputTotalTokens,
    reasoningTokens: sql`coalesce(${table.reasoningTokens}, 0)`,
    totalTokens: sql`coalesce(${table.totalTokens}, ${inputTotalTokens} + ${table.outputTokens})`,
  };
};

const USAGE_FIELDS = Object.keys(
  getTableColumns(usageQuarterHours)
) as (keyof typeof usageQuarterHours.$inferSelect)[];

// The usage in these ranges, to select from as `usage`. The filter applies to
// each table so it can use that table's index.
export const usageRows = (
  ranges: readonly UsageRange[],
  filter?: (table: UsageTable) => SQL | undefined
) => {
  const selects = ranges.map(({ table, from, until }) => {
    const values = { ...getTableColumns(table), ...storedTotals(table) };
    const fields = USAGE_FIELDS.map(
      (field) =>
        sql`${values[field]} as ${sql.identifier(usageQuarterHours[field].name)}`
    );
    const where = and(
      gte(table.bucketStart, from),
      until === undefined ? undefined : lt(table.bucketStart, until),
      filter?.(table)
    );
    return sql`select ${sql.join(fields, sql`, `)} from ${table} where ${where}`;
  });
  return new Subquery(
    sql.join(selects, sql` union all `),
    getTableColumns(usage),
    "usage"
  );
};

// The start of the bucket a row falls in, counting buckets from midnight at a
// UTC offset. libSQL binds numbers as REALs, so the division needs an explicit
// integer truncation.
export const usageBucketOf = (sizeMs: number, offsetMs = 0) =>
  sql<number>`cast((${usage.bucketStart} + ${offsetMs}) / ${sizeMs} as integer) * ${sizeMs} - ${offsetMs}`;
