import { toNonNegativeInteger } from "../../utils/number";
import type { Database } from "../index";
import {
  planUsageRanges,
  QUARTER_HOUR_MS,
  toUsageBucketStart,
  usageBucketOf,
  usageRows,
  type UsageRange,
} from "./usage-ranges";
import { hasQuarterHours } from "./usage-rollups";
import {
  byRequestsThenRecency,
  CACHE_REPAID_COLUMNS,
  countUsage,
  groupUsageBy,
  summarizeEndpoints,
  summarizeModels,
  sumUsage,
  usageGroupsQuery,
  usageTotals,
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
  const since = toUsageBucketStart(toNonNegativeInteger(sinceMs));
  const bucketSizeMs = computeBucketSizeMs(windowMs);
  const bucket = usageBucketOf(bucketSizeMs);
  const previousSince = sinceMs - windowMs;
  // Charts with bars shorter than a quarter hour need the minutes.
  const useQuarterHours =
    bucketSizeMs >= QUARTER_HOUR_MS &&
    (await hasQuarterHours(database, { from: previousSince }));
  const current = planUsageRanges({ from: since }, useQuarterHours);
  const previous = planUsageRanges(
    { from: previousSince, until: since },
    useQuarterHours
  );

  const bucketTotals = (ranges: readonly UsageRange[]) =>
    database
      .select({ bucketStart: bucket, ...usageTotals })
      .from(usageRows(ranges))
      .groupBy(bucket)
      .orderBy(bucket);

  const [groups, bucketRows, previousBucketRows] = await database.batch([
    usageGroupsQuery(database, current),
    bucketTotals(current),
    bucketTotals(previous),
  ]);

  const providerGroups = groupUsageBy(groups, (row) => [row.provider]);
  // Every key and account with failed requests, worst first, including keys
  // too quiet for byKey.
  const failures = groupUsageBy(groups, (row) => [
    row.apiKeyId,
    row.providerAccountId,
  ])
    .map((rows) => ({
      apiKeyId: rows[0].apiKeyId,
      providerAccountId: rows[0].providerAccountId,
      ...sumUsage(rows),
    }))
    .filter((row) => row.requestCount > row.successCount)
    .sort(
      (left, right) =>
        right.requestCount -
        right.successCount -
        (left.requestCount - left.successCount)
    );

  return {
    totals: sumUsage(groups),
    previousTotals: sumUsage(previousBucketRows),
    byProvider: providerGroups
      .map((rows) => ({ provider: rows[0].provider, ...sumUsage(rows) }))
      .sort((left, right) => right.requestCount - left.requestCount),
    byEndpoint: summarizeEndpoints(groups)
      .sort(byRequestsThenRecency)
      .slice(0, DASHBOARD_BREAKDOWN_LIMIT),
    byModel: summarizeModels(groups, DASHBOARD_BREAKDOWN_LIMIT),
    byKey: groupUsageBy(groups, (row) => [row.apiKeyId])
      .map((rows) => ({ apiKeyId: rows[0].apiKeyId, ...sumUsage(rows) }))
      .sort(byRequestsThenRecency)
      .slice(0, DASHBOARD_BREAKDOWN_LIMIT),
    failures: failures.slice(0, DASHBOARD_BREAKDOWN_LIMIT),
    failureCount: failures.length,
    rateLimitedKeyCount: new Set(
      failures.filter((row) => row.rateLimitCount).map((row) => row.apiKeyId)
    ).size,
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
