import { gte, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import type { PromptCacheMissGroup } from "../../usage/prompt-cache";
import { calculateSuccessRate } from "../../usage/request-outcome";
import { toNonNegativeInteger } from "../../utils/number";
import type { Database } from "../index";
import { providers, requestUsageBuckets, type Provider } from "../schema";

const USAGE_BUCKET_MS = 60_000;
export const QUARTER_HOUR_MS = 15 * USAGE_BUCKET_MS;

export const CACHE_REPAID_COLUMNS = {
  main: {
    account: "cacheRepaidMainAccountTokens",
    expired: "cacheRepaidMainExpiredTokens",
    changed: "cacheRepaidMainChangedTokens",
    unknown: "cacheRepaidMainUnknownTokens",
  },
  side: {
    account: "cacheRepaidSideAccountTokens",
    expired: "cacheRepaidSideExpiredTokens",
    changed: "cacheRepaidSideChangedTokens",
    unknown: "cacheRepaidSideUnknownTokens",
  },
} as const;

export type CacheRepaidColumn =
  (typeof CACHE_REPAID_COLUMNS)[keyof typeof CACHE_REPAID_COLUMNS][PromptCacheMissGroup];

export const CACHE_REPAID_GROUP_COLUMNS = [
  ...Object.values(CACHE_REPAID_COLUMNS.main),
  ...Object.values(CACHE_REPAID_COLUMNS.side),
] as const;

export const DAY_MS = 86_400_000;

export const toUtcDayStart = (timestampMs: number): number =>
  timestampMs - (timestampMs % DAY_MS);

export const toUsageBucketStart = (timestampMs: number): number =>
  timestampMs - (timestampMs % USAGE_BUCKET_MS);

export const toQuarterHourStart = (timestampMs: number): number =>
  timestampMs - (timestampMs % QUARTER_HOUR_MS);

const maxTimestamp = (left: number | null, right: unknown): number | null => {
  if (right === null || right === undefined) {
    return left;
  }

  const rightValue = toNonNegativeInteger(right);
  if (left === null || rightValue > left) {
    return rightValue;
  }

  return left;
};

const parseProvider = (value: string): Provider | null => {
  return providers.find((provider) => provider === value) ?? null;
};

type UsageBucketsTable = typeof requestUsageBuckets;

const selectUsageCounterSums = (table: UsageBucketsTable) => ({
  requestCount: sql<number>`sum(${table.requestCount})`,
  successCount: sql<number>`sum(${table.successCount})`,
  clientErrorCount: sql<number>`sum(${table.clientErrorCount})`,
  serverErrorCount: sql<number>`sum(${table.serverErrorCount})`,
  authErrorCount: sql<number>`sum(${table.authErrorCount})`,
  rateLimitCount: sql<number>`sum(${table.rateLimitCount})`,
  proxyErrorCount: sql<number>`sum(${table.proxyErrorCount})`,
  upstreamErrorCount: sql<number>`sum(${table.upstreamErrorCount})`,
});

const selectUsageLatencySums = (table: UsageBucketsTable) => ({
  totalLatencyMs: sql<number>`sum(${table.totalLatencyMs})`,
  maxLatencyMs: sql<number>`max(${table.maxLatencyMs})`,
});

export const selectUsageTokenSums = (table: UsageBucketsTable) => ({
  inputTokens: sql<number>`sum(${table.inputTokens})`,
  inputTotalTokens: sql<number>`sum(coalesce(${table.inputTotalTokens}, ${table.inputTokens} + ${table.cacheReadTokens} + ${table.cacheWriteTokens}))`,
  outputTokens: sql<number>`sum(${table.outputTokens})`,
  reasoningTokens: sql<number>`sum(coalesce(${table.reasoningTokens}, 0))`,
  totalTokens: sql<number>`sum(coalesce(${table.totalTokens}, coalesce(${table.inputTotalTokens}, ${table.inputTokens} + ${table.cacheReadTokens} + ${table.cacheWriteTokens}) + ${table.outputTokens}))`,
  cacheReadTokens: sql<number>`sum(${table.cacheReadTokens})`,
  cacheWriteTokens: sql<number>`sum(${table.cacheWriteTokens})`,
});

const selectUsageLastRequestAtMax = (table: UsageBucketsTable) => ({
  lastRequestAt: sql<number>`max(${table.lastRequestAt})`,
});

export const selectUsageTotals = (table: UsageBucketsTable) => ({
  ...selectUsageCounterSums(table),
  ...selectUsageLatencySums(table),
  ...selectUsageTokenSums(table),
  ...selectUsageLastRequestAtMax(table),
});

export const selectCacheRepaidSums = Object.fromEntries(
  CACHE_REPAID_GROUP_COLUMNS.map((column) => [
    column,
    sql<number>`sum(${requestUsageBuckets[column]})`,
  ])
) as Record<CacheRepaidColumn, SQL<number>>;

// SQLite prefers walking a whole index already in GROUP BY order over seeking
// to the time range. The unary + keeps an index from supplying that order.
export const groupByUnindexed = (column: SQLiteColumn): SQL => sql`+${column}`;

// Every usage breakdown is folded from these rows, so a view reads its time
// range once however many breakdowns it shows.
export const usageGroupsQuery = (database: Database, filter: SQL | undefined) =>
  database
    .select({
      apiKeyId: requestUsageBuckets.apiKeyId,
      providerAccountId: requestUsageBuckets.providerAccountId,
      provider: requestUsageBuckets.provider,
      endpoint: requestUsageBuckets.endpoint,
      model: requestUsageBuckets.model,
      ...selectUsageTotals(requestUsageBuckets),
      ...selectCacheRepaidSums,
    })
    .from(requestUsageBuckets)
    .where(filter)
    .groupBy(
      groupByUnindexed(requestUsageBuckets.apiKeyId),
      groupByUnindexed(requestUsageBuckets.providerAccountId),
      requestUsageBuckets.provider,
      requestUsageBuckets.endpoint,
      requestUsageBuckets.model
    );

export type UsageGroup = Awaited<ReturnType<typeof usageGroupsQuery>>[number];

export const listUsageGroups = (
  database: Database,
  sinceMs: number
): Promise<UsageGroup[]> =>
  usageGroupsQuery(
    database,
    gte(
      requestUsageBuckets.bucketStart,
      toUsageBucketStart(toNonNegativeInteger(sinceMs))
    )
  );

export type UsageTotals = {
  requestCount: number;
  successCount: number;
  clientErrorCount: number;
  serverErrorCount: number;
  authErrorCount: number;
  rateLimitCount: number;
  proxyErrorCount: number;
  upstreamErrorCount: number;
  totalLatencyMs: number;
  maxLatencyMs: number;
  inputTokens: number;
  inputTotalTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  lastRequestAt: number | null;
};

export type AveragedUsageTotals = Omit<UsageTotals, "totalLatencyMs"> & {
  successRate: number | null;
  avgLatencyMs: number;
};

const emptyUsageTotals = (): UsageTotals => ({
  requestCount: 0,
  successCount: 0,
  clientErrorCount: 0,
  serverErrorCount: 0,
  authErrorCount: 0,
  rateLimitCount: 0,
  proxyErrorCount: 0,
  upstreamErrorCount: 0,
  totalLatencyMs: 0,
  maxLatencyMs: 0,
  inputTokens: 0,
  inputTotalTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  lastRequestAt: null,
});

type UsageTotalsRow = {
  requestCount: unknown;
  successCount: unknown;
  clientErrorCount: unknown;
  serverErrorCount: unknown;
  authErrorCount?: unknown;
  rateLimitCount?: unknown;
  proxyErrorCount?: unknown;
  upstreamErrorCount?: unknown;
  totalLatencyMs: unknown;
  maxLatencyMs: unknown;
  inputTokens?: unknown;
  inputTotalTokens?: unknown;
  outputTokens?: unknown;
  reasoningTokens?: unknown;
  totalTokens?: unknown;
  cacheReadTokens?: unknown;
  cacheWriteTokens?: unknown;
  lastRequestAt: unknown;
};

const applyTotalsRow = (target: UsageTotals, row: UsageTotalsRow): void => {
  target.requestCount += toNonNegativeInteger(row.requestCount);
  target.successCount += toNonNegativeInteger(row.successCount);
  target.clientErrorCount += toNonNegativeInteger(row.clientErrorCount);
  target.serverErrorCount += toNonNegativeInteger(row.serverErrorCount);
  target.authErrorCount += toNonNegativeInteger(row.authErrorCount);
  target.rateLimitCount += toNonNegativeInteger(row.rateLimitCount);
  target.proxyErrorCount += toNonNegativeInteger(row.proxyErrorCount);
  target.upstreamErrorCount += toNonNegativeInteger(row.upstreamErrorCount);
  target.totalLatencyMs += toNonNegativeInteger(row.totalLatencyMs);
  target.maxLatencyMs = Math.max(
    target.maxLatencyMs,
    toNonNegativeInteger(row.maxLatencyMs)
  );
  target.inputTokens += toNonNegativeInteger(row.inputTokens);
  target.inputTotalTokens += toNonNegativeInteger(row.inputTotalTokens);
  target.outputTokens += toNonNegativeInteger(row.outputTokens);
  target.reasoningTokens += toNonNegativeInteger(row.reasoningTokens);
  target.totalTokens += toNonNegativeInteger(row.totalTokens);
  target.cacheReadTokens += toNonNegativeInteger(row.cacheReadTokens);
  target.cacheWriteTokens += toNonNegativeInteger(row.cacheWriteTokens);
  target.lastRequestAt = maxTimestamp(target.lastRequestAt, row.lastRequestAt);
};

export const toAveragedTotals = (totals: UsageTotals): AveragedUsageTotals => ({
  requestCount: totals.requestCount,
  successCount: totals.successCount,
  successRate: calculateSuccessRate(totals),
  clientErrorCount: totals.clientErrorCount,
  serverErrorCount: totals.serverErrorCount,
  authErrorCount: totals.authErrorCount,
  rateLimitCount: totals.rateLimitCount,
  proxyErrorCount: totals.proxyErrorCount,
  upstreamErrorCount: totals.upstreamErrorCount,
  avgLatencyMs:
    totals.requestCount > 0
      ? Math.round(totals.totalLatencyMs / totals.requestCount)
      : 0,
  maxLatencyMs: totals.maxLatencyMs,
  inputTokens: totals.inputTokens,
  inputTotalTokens: totals.inputTotalTokens,
  outputTokens: totals.outputTokens,
  reasoningTokens: totals.reasoningTokens,
  totalTokens: totals.totalTokens,
  cacheReadTokens: totals.cacheReadTokens,
  cacheWriteTokens: totals.cacheWriteTokens,
  lastRequestAt: totals.lastRequestAt,
});

export const sumUsage = (
  rows: readonly UsageTotalsRow[]
): AveragedUsageTotals => {
  const totals = emptyUsageTotals();
  for (const row of rows) {
    applyTotalsRow(totals, row);
  }
  return toAveragedTotals(totals);
};

// Groups come back in key order, so rows that tie in a later sort keep a
// stable order.
export const groupUsageBy = <Row>(
  rows: readonly Row[],
  keyOf: (row: Row) => readonly string[]
): [Row, ...Row[]][] => {
  const groups = new Map<string, [Row, ...Row[]]>();
  for (const row of rows) {
    const key = keyOf(row).join("\u0000");
    const group = groups.get(key);
    if (group) {
      group.push(row);
    } else {
      groups.set(key, [row]);
    }
  }
  return Array.from(groups)
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([, group]) => group);
};

export const byRequestsThenRecency = (
  left: Pick<UsageTotals, "requestCount" | "lastRequestAt">,
  right: Pick<UsageTotals, "requestCount" | "lastRequestAt">
): number =>
  right.requestCount - left.requestCount ||
  (right.lastRequestAt ?? 0) - (left.lastRequestAt ?? 0);

export type UsageProviderSummary = Omit<
  UsageTotals,
  "totalLatencyMs" | "maxLatencyMs" | "lastRequestAt"
> & {
  provider: Provider;
};

export const countUsage = (
  rows: readonly UsageTotalsRow[]
): Omit<UsageProviderSummary, "provider"> => {
  const {
    successRate: _successRate,
    avgLatencyMs: _avgLatencyMs,
    maxLatencyMs: _maxLatencyMs,
    lastRequestAt: _lastRequestAt,
    ...counts
  } = sumUsage(rows);
  return counts;
};

export const summarizeUsageBy = (
  groups: readonly UsageGroup[],
  column: "apiKeyId" | "providerAccountId"
): (AveragedUsageTotals & {
  groupKey: string;
  providers: UsageProviderSummary[];
})[] =>
  groupUsageBy(groups, (row) => [row[column]])
    .map((rows) => ({
      groupKey: rows[0][column],
      ...sumUsage(rows),
      providers: groupUsageBy(rows, (row) => [row.provider])
        .flatMap((providerRows) => {
          const provider = parseProvider(providerRows[0].provider);
          return provider ? [{ provider, ...countUsage(providerRows) }] : [];
        })
        .sort((left, right) => right.requestCount - left.requestCount),
    }))
    .sort(byRequestsThenRecency);

export type UsageEndpointBreakdown = Omit<
  AveragedUsageTotals,
  "successRate"
> & {
  provider: Provider;
  endpoint: string;
};

const breakdownTotals = (rows: readonly UsageGroup[]) => {
  const { successRate: _, ...totals } = sumUsage(rows);
  return totals;
};

export const summarizeEndpoints = (
  groups: readonly UsageGroup[]
): UsageEndpointBreakdown[] =>
  groupUsageBy(groups, (row) => [row.provider, row.endpoint])
    .flatMap((rows) => {
      const provider = parseProvider(rows[0].provider);
      return provider
        ? [{ provider, endpoint: rows[0].endpoint, ...breakdownTotals(rows) }]
        : [];
    })
    .sort((left, right) => right.requestCount - left.requestCount);

export type UsageModelBreakdown = UsageEndpointBreakdown & {
  model: string;
};

const modelQuality = (row: UsageModelBreakdown): number =>
  (row.model.trim().length > 0 ? 2 : 0) + (row.successCount > 0 ? 1 : 0);

// A limit keeps the most used and most recent models, whatever their tokens.
export const summarizeModels = (
  groups: readonly UsageGroup[],
  limit = Number.POSITIVE_INFINITY
): UsageModelBreakdown[] =>
  groupUsageBy(groups, (row) => [row.provider, row.endpoint, row.model])
    .flatMap((rows) => {
      const [{ endpoint, model }] = rows;
      const provider = parseProvider(rows[0].provider);
      return provider
        ? [{ provider, endpoint, model, ...breakdownTotals(rows) }]
        : [];
    })
    .sort(
      (left, right) =>
        modelQuality(right) - modelQuality(left) ||
        byRequestsThenRecency(left, right)
    )
    .slice(0, limit)
    .sort(
      (left, right) =>
        modelQuality(right) - modelQuality(left) ||
        right.requestCount - left.requestCount ||
        right.outputTokens - left.outputTokens ||
        right.inputTokens - left.inputTokens ||
        (right.lastRequestAt ?? 0) - (left.lastRequestAt ?? 0)
    );
