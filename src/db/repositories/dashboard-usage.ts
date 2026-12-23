import { and, gte, lt, sql, type SQL } from "drizzle-orm";

import { toNonNegativeInteger } from "../../utils/number";
import type { Database } from "../index";
import { requestUsageBuckets } from "../schema";
import {
  byRequestsThenRecency,
  CACHE_REPAID_COLUMNS,
  countUsage,
  groupUsageBy,
  selectUsageTotals,
  summarizeEndpoints,
  summarizeModels,
  sumUsage,
  toUsageBucketStart,
  usageGroupsQuery,
  type CacheRepaidColumn,
  type UsageGroup,
} from "./usage-shared";

const computeBucketSizeMs = (windowMs: number): number => {
  if (windowMs <= 3_600_000) return 60_000;
  if (windowMs <= 21_600_000) return 300_000;
  if (windowMs <= 86_400_000) return 900_000;
  if (windowMs <= 604_800_000) return 3_600_000;
  return 14_400_000;
};

const summarizeCacheRepaid = (
  groups: readonly UsageGroup[],
  columns: (typeof CACHE_REPAID_COLUMNS)["main" | "side"]
) => {
  const sum = (column: CacheRepaidColumn): number =>
    groups.reduce(
      (total, group) => total + toNonNegativeInteger(group[column]),
      0
    );
  return {
    account: sum(columns.account),
    expired: sum(columns.expired),
    changed: sum(columns.changed),
    unknown: sum(columns.unknown),
  };
};

const DASHBOARD_BREAKDOWN_LIMIT = 120;

export const getDashboardUsage = async (
  database: Database,
  sinceMs: number,
  windowMs: number
) => {
  const sinceBucket = toUsageBucketStart(toNonNegativeInteger(sinceMs));
  const previousSinceBucket = toUsageBucketStart(
    toNonNegativeInteger(sinceMs - windowMs)
  );
  const bucketSizeMs = computeBucketSizeMs(windowMs);
  // libSQL binds the bucket size as a REAL, so division needs an explicit
  // integer truncation before multiplying back to a bucket boundary.
  const aggregatedBucket = sql<number>`cast(${requestUsageBuckets.bucketStart} / ${bucketSizeMs} as integer) * ${bucketSizeMs}`;

  const bucketTotals = (filter: SQL | undefined) =>
    database
      .select({
        bucketStart: aggregatedBucket,
        ...selectUsageTotals(requestUsageBuckets),
      })
      .from(requestUsageBuckets)
      .where(filter)
      .groupBy(aggregatedBucket)
      .orderBy(aggregatedBucket);
  const currentFilter = gte(requestUsageBuckets.bucketStart, sinceBucket);

  const [groups, bucketRows, previousBucketRows] = await database.batch([
    usageGroupsQuery(database, currentFilter),
    bucketTotals(currentFilter),
    bucketTotals(
      and(
        gte(requestUsageBuckets.bucketStart, previousSinceBucket),
        lt(requestUsageBuckets.bucketStart, sinceBucket)
      )
    ),
  ]);

  const providerGroups = groupUsageBy(groups, (row) => [row.provider]);

  return {
    totals: sumUsage(groups),
    previousTotals: sumUsage(previousBucketRows),
    byProvider: providerGroups
      .map((rows) => ({ provider: rows[0].provider, ...sumUsage(rows) }))
      .sort((left, right) => right.requestCount - left.requestCount),
    byEndpoint: summarizeEndpoints(groups)
      .sort(byRequestsThenRecency)
      .slice(0, DASHBOARD_BREAKDOWN_LIMIT),
    byModel: summarizeModels(groups).slice(0, DASHBOARD_BREAKDOWN_LIMIT),
    byKey: groupUsageBy(groups, (row) => [row.apiKeyId])
      .map((rows) => ({ apiKeyId: rows[0].apiKeyId, ...sumUsage(rows) }))
      .sort(byRequestsThenRecency)
      .slice(0, DASHBOARD_BREAKDOWN_LIMIT),
    buckets: bucketRows.map((row) => ({
      bucketStart: toNonNegativeInteger(row.bucketStart),
      ...countUsage([row]),
    })),
    previousBuckets: previousBucketRows.map((row) => ({
      bucketStart: toNonNegativeInteger(row.bucketStart),
      requestCount: toNonNegativeInteger(row.requestCount),
    })),
    bucketSizeMs,
    // Re-paid prompt-cache tokens by miss reason group, for main turns and
    // for subagent or side requests.
    promptCacheRepaid: providerGroups.map((rows) => ({
      provider: rows[0].provider,
      main: summarizeCacheRepaid(rows, CACHE_REPAID_COLUMNS.main),
      side: summarizeCacheRepaid(rows, CACHE_REPAID_COLUMNS.side),
    })),
  };
};
