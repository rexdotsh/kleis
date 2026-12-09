import { and, desc, gte, lt, sql } from "drizzle-orm";

import { toNonNegativeInteger } from "../../utils/number";
import type { Database } from "../index";
import { requestUsageBuckets } from "../schema";
import { CACHE_REPAID_COLUMNS } from "./request-usage";
import {
  averageUsageRow,
  mapEndpointUsageRows,
  mapModelUsageRows,
  mapUsageBucketRows,
  selectUsageCounterSums,
  selectUsageTokenSums,
  selectUsageTotals,
  toUsageBucketStart,
} from "./usage-shared";

const computeBucketSizeMs = (windowMs: number): number => {
  if (windowMs <= 3_600_000) return 60_000;
  if (windowMs <= 21_600_000) return 300_000;
  if (windowMs <= 86_400_000) return 900_000;
  if (windowMs <= 604_800_000) return 3_600_000;
  return 14_400_000;
};

const sumCacheRepaid = (
  columns: (typeof CACHE_REPAID_COLUMNS)["main" | "side"]
) => ({
  account: sql<number>`sum(${requestUsageBuckets[columns.account]})`,
  expired: sql<number>`sum(${requestUsageBuckets[columns.expired]})`,
  changed: sql<number>`sum(${requestUsageBuckets[columns.changed]})`,
  unknown: sql<number>`sum(${requestUsageBuckets[columns.unknown]})`,
});

const mapCacheRepaid = (
  sums: Record<keyof ReturnType<typeof sumCacheRepaid>, unknown>
) => ({
  account: toNonNegativeInteger(sums.account),
  expired: toNonNegativeInteger(sums.expired),
  changed: toNonNegativeInteger(sums.changed),
  unknown: toNonNegativeInteger(sums.unknown),
});

const DASHBOARD_BUCKET_LIMIT = 200;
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

  const currentFilter = gte(requestUsageBuckets.bucketStart, sinceBucket);
  const previousFilter = and(
    gte(requestUsageBuckets.bucketStart, previousSinceBucket),
    lt(requestUsageBuckets.bucketStart, sinceBucket)
  );

  const fullSelect = selectUsageTotals(requestUsageBuckets);

  const [
    totalsRows,
    previousTotalsRows,
    providerRows,
    endpointRows,
    modelRows,
    keyRows,
    bucketRows,
    previousBucketRows,
    cacheRepaidRows,
  ] = await database.batch([
    database.select(fullSelect).from(requestUsageBuckets).where(currentFilter),
    database.select(fullSelect).from(requestUsageBuckets).where(previousFilter),
    database
      .select({
        provider: requestUsageBuckets.provider,
        ...fullSelect,
      })
      .from(requestUsageBuckets)
      .where(currentFilter)
      .groupBy(requestUsageBuckets.provider),
    database
      .select({
        provider: requestUsageBuckets.provider,
        endpoint: requestUsageBuckets.endpoint,
        ...fullSelect,
      })
      .from(requestUsageBuckets)
      .where(currentFilter)
      .groupBy(requestUsageBuckets.provider, requestUsageBuckets.endpoint)
      .orderBy(
        desc(sql<number>`sum(${requestUsageBuckets.requestCount})`),
        desc(sql<number>`max(${requestUsageBuckets.lastRequestAt})`)
      )
      .limit(DASHBOARD_BREAKDOWN_LIMIT),
    database
      .select({
        provider: requestUsageBuckets.provider,
        endpoint: requestUsageBuckets.endpoint,
        model: requestUsageBuckets.model,
        ...fullSelect,
      })
      .from(requestUsageBuckets)
      .where(currentFilter)
      .groupBy(
        requestUsageBuckets.provider,
        requestUsageBuckets.endpoint,
        requestUsageBuckets.model
      )
      .orderBy(
        desc(
          sql<number>`case when trim(${requestUsageBuckets.model}) <> '' then 1 else 0 end`
        ),
        desc(
          sql<number>`case when sum(${requestUsageBuckets.successCount}) > 0 then 1 else 0 end`
        ),
        desc(sql<number>`sum(${requestUsageBuckets.requestCount})`),
        desc(sql<number>`max(${requestUsageBuckets.lastRequestAt})`)
      )
      .limit(DASHBOARD_BREAKDOWN_LIMIT),
    database
      .select({
        apiKeyId: requestUsageBuckets.apiKeyId,
        ...fullSelect,
      })
      .from(requestUsageBuckets)
      .where(currentFilter)
      .groupBy(requestUsageBuckets.apiKeyId)
      .orderBy(
        desc(sql<number>`sum(${requestUsageBuckets.requestCount})`),
        desc(sql<number>`max(${requestUsageBuckets.lastRequestAt})`)
      )
      .limit(DASHBOARD_BREAKDOWN_LIMIT),
    database
      .select({
        bucketStart: aggregatedBucket,
        ...selectUsageCounterSums(requestUsageBuckets),
        ...selectUsageTokenSums(requestUsageBuckets),
      })
      .from(requestUsageBuckets)
      .where(currentFilter)
      .groupBy(aggregatedBucket)
      .orderBy(desc(aggregatedBucket))
      .limit(DASHBOARD_BUCKET_LIMIT),
    database
      .select({
        bucketStart: aggregatedBucket,
        requestCount: sql<number>`sum(${requestUsageBuckets.requestCount})`,
      })
      .from(requestUsageBuckets)
      .where(previousFilter)
      .groupBy(aggregatedBucket)
      .orderBy(desc(aggregatedBucket))
      .limit(DASHBOARD_BUCKET_LIMIT),
    database
      .select({
        provider: requestUsageBuckets.provider,
        main: sumCacheRepaid(CACHE_REPAID_COLUMNS.main),
        side: sumCacheRepaid(CACHE_REPAID_COLUMNS.side),
      })
      .from(requestUsageBuckets)
      .where(currentFilter)
      .groupBy(requestUsageBuckets.provider),
  ]);

  const byProvider = providerRows
    .map((row) => ({ provider: row.provider, ...averageUsageRow(row) }))
    .sort((a, b) => b.requestCount - a.requestCount);

  const byKey = keyRows
    .map((row) => ({ apiKeyId: row.apiKeyId, ...averageUsageRow(row) }))
    .sort(
      (a, b) =>
        b.requestCount - a.requestCount ||
        (b.lastRequestAt ?? 0) - (a.lastRequestAt ?? 0)
    );

  return {
    totals: averageUsageRow(totalsRows[0]),
    previousTotals: averageUsageRow(previousTotalsRows[0]),
    byProvider,
    byEndpoint: mapEndpointUsageRows(endpointRows),
    byModel: mapModelUsageRows(modelRows),
    byKey,
    buckets: mapUsageBucketRows(bucketRows),
    previousBuckets: previousBucketRows
      .map((row) => ({
        bucketStart: toNonNegativeInteger(row.bucketStart),
        requestCount: toNonNegativeInteger(row.requestCount),
      }))
      .reverse(),
    bucketSizeMs,
    // Re-paid prompt-cache tokens by miss reason group, for main turns and
    // for subagent or side requests.
    promptCacheRepaid: cacheRepaidRows.map((row) => ({
      provider: row.provider,
      main: mapCacheRepaid(row.main),
      side: mapCacheRepaid(row.side),
    })),
  };
};
