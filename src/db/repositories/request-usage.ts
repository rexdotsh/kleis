import { and, eq, getTableColumns, gte, sql } from "drizzle-orm";

import type { ProxyEndpoint } from "../../providers/proxy-endpoints";
import {
  classifyRequestOutcome,
  type UsageRequestSource,
} from "../../usage/request-outcome";
import {
  PROMPT_CACHE_MISS_GROUPS,
  type PromptCacheMissGroup,
} from "../../usage/prompt-cache";
import type { TokenUsage } from "../../usage/token-usage";
import { toNonNegativeInteger } from "../../utils/number";
import type { Database } from "../index";
import { apiKeys, requestUsageBuckets, type Provider } from "../schema";
import {
  averageUsageRow,
  mapEndpointUsageRows,
  mapModelUsageRows,
  mapUsageBucketRows,
  selectUsageCounterSums,
  selectUsageTokenSums,
  selectUsageTotals,
  summarizeGroupedUsageRows,
  toUsageBucketStart,
  usageDetailQueries,
  type AveragedUsageTotals,
  type UsageBucketRow,
  type UsageEndpointBreakdown,
  type UsageModelBreakdown,
  type UsageProviderSummary,
} from "./usage-shared";

export const MISSING_PROVIDER_ACCOUNT_ID = "__missing__";

export type RecordRequestUsageInput = {
  apiKeyId: string;
  providerAccountId: string;
  provider: Provider;
  endpoint: ProxyEndpoint;
  model: string;
  source: UsageRequestSource;
  statusCode: number;
  durationMs: number;
  occurredAt: number;
  tokenUsage?: TokenUsage | null;
};

export type RecordTokenUsageInput = {
  apiKeyId: string;
  providerAccountId: string;
  provider: Provider;
  endpoint: ProxyEndpoint;
  model: string;
  occurredAt: number;
  tokenUsage: TokenUsage;
};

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

type CacheRepaidColumn =
  (typeof CACHE_REPAID_COLUMNS)[keyof typeof CACHE_REPAID_COLUMNS][PromptCacheMissGroup];

export const CACHE_REPAID_GROUP_COLUMNS = [
  ...Object.values(CACHE_REPAID_COLUMNS.main),
  ...Object.values(CACHE_REPAID_COLUMNS.side),
] as const;

const cacheRepaidColumns = (
  miss: TokenUsage["cacheMiss"]
): Record<CacheRepaidColumn, number> => {
  const columns = Object.fromEntries(
    CACHE_REPAID_GROUP_COLUMNS.map((column) => [column, 0])
  ) as Record<CacheRepaidColumn, number>;
  if (miss) {
    const traffic = miss.isMain ? "main" : "side";
    const group = PROMPT_CACHE_MISS_GROUPS[miss.reason];
    columns[CACHE_REPAID_COLUMNS[traffic][group]] = toNonNegativeInteger(
      miss.repaidTokens
    );
  }
  return columns;
};

const tokenColumns = (tokenUsage: TokenUsage | null | undefined) => {
  const inputTokens = toNonNegativeInteger(tokenUsage?.inputTokens);
  const outputTokens = toNonNegativeInteger(tokenUsage?.outputTokens);
  const cacheReadTokens = toNonNegativeInteger(tokenUsage?.cacheReadTokens);
  const cacheWriteTokens = toNonNegativeInteger(tokenUsage?.cacheWriteTokens);
  const inputTotalTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheRepaidTokens: tokenUsage?.cacheMiss?.isMain
      ? toNonNegativeInteger(tokenUsage.cacheMiss.repaidTokens)
      : 0,
    ...cacheRepaidColumns(tokenUsage?.cacheMiss),
    inputTotalTokens,
    reasoningTokens: toNonNegativeInteger(tokenUsage?.reasoningTokens),
    totalTokens: toNonNegativeInteger(
      tokenUsage?.totalTokens ?? inputTotalTokens + outputTokens
    ),
  };
};

const usageBucketConflictTarget = [
  requestUsageBuckets.bucketStart,
  requestUsageBuckets.apiKeyId,
  requestUsageBuckets.providerAccountId,
  requestUsageBuckets.provider,
  requestUsageBuckets.endpoint,
  requestUsageBuckets.model,
];

export type UsageBucketWrite = typeof requestUsageBuckets.$inferInsert & {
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
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheRepaidTokens: number;
  inputTotalTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  lastRequestAt: number;
} & Record<CacheRepaidColumn, number>;

export const buildRequestUsageRow = (
  input: RecordRequestUsageInput
): UsageBucketWrite => {
  const occurredAt = toNonNegativeInteger(input.occurredAt);
  const durationMs = toNonNegativeInteger(input.durationMs);
  const counters = classifyRequestOutcome(input.statusCode, input.source);
  return {
    bucketStart: toUsageBucketStart(occurredAt),
    apiKeyId: input.apiKeyId,
    providerAccountId: input.providerAccountId,
    provider: input.provider,
    endpoint: input.endpoint,
    model: input.model,
    requestCount: 1,
    ...counters,
    totalLatencyMs: durationMs,
    maxLatencyMs: durationMs,
    ...tokenColumns(input.tokenUsage),
    lastRequestAt: occurredAt,
  };
};

export const buildTokenUsageRow = (
  input: RecordTokenUsageInput
): UsageBucketWrite => {
  const occurredAt = toNonNegativeInteger(input.occurredAt);
  return {
    bucketStart: toUsageBucketStart(occurredAt),
    apiKeyId: input.apiKeyId,
    providerAccountId: input.providerAccountId,
    provider: input.provider,
    endpoint: input.endpoint,
    model: input.model,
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
    ...tokenColumns(input.tokenUsage),
    lastRequestAt: occurredAt,
  };
};

const USAGE_UPSERT_BATCH_SIZE = 100;
const buckets = requestUsageBuckets;
const excluded = (column: { name: string }) =>
  sql.raw(`excluded."${column.name}"`);
const addExcluded = (column: { name: string }) =>
  sql`${column} + ${excluded(column)}`;
const storedInputTotalTokens = sql`coalesce(${buckets.inputTotalTokens}, ${buckets.inputTokens} + ${buckets.cacheReadTokens} + ${buckets.cacheWriteTokens})`;

// INSERT ... SELECT expects values in table order, not the row builder's order.
const bucketFields = Object.keys(
  getTableColumns(buckets)
) as (keyof UsageBucketWrite)[];
const bucketColumns = bucketFields.map((field) =>
  sql.identifier(buckets[field].name)
);

// Check existence inside the write: streams can finish after key deletion,
// but rotated and revoked keys still own their usage.
const rowsForExistingKeys = (rows: readonly UsageBucketWrite[]) => {
  const values = rows.map(
    (row) => sql`${bucketFields.map((field) => row[field])}`
  );
  return sql`
    with incoming ${bucketColumns} as (values ${sql.join(values, sql`, `)})
    select * from incoming where api_key_id in (select ${apiKeys.id} from ${apiKeys})
  `;
};

// Adds each row to its bucket. Rows from before the token columns existed
// derive their totals from the legacy input and cache columns.
export const upsertUsageRows = async (
  database: Database,
  rows: readonly UsageBucketWrite[]
): Promise<void> => {
  const statements = [];
  for (let index = 0; index < rows.length; index += USAGE_UPSERT_BATCH_SIZE) {
    const chunk = rows.slice(index, index + USAGE_UPSERT_BATCH_SIZE);
    const statement = database
      .insert(buckets)
      .select(rowsForExistingKeys(chunk))
      .onConflictDoUpdate({
        target: usageBucketConflictTarget,
        set: {
          requestCount: addExcluded(buckets.requestCount),
          successCount: addExcluded(buckets.successCount),
          clientErrorCount: addExcluded(buckets.clientErrorCount),
          serverErrorCount: addExcluded(buckets.serverErrorCount),
          authErrorCount: addExcluded(buckets.authErrorCount),
          rateLimitCount: addExcluded(buckets.rateLimitCount),
          proxyErrorCount: addExcluded(buckets.proxyErrorCount),
          upstreamErrorCount: addExcluded(buckets.upstreamErrorCount),
          totalLatencyMs: addExcluded(buckets.totalLatencyMs),
          maxLatencyMs: sql`max(${buckets.maxLatencyMs}, ${excluded(buckets.maxLatencyMs)})`,
          inputTokens: addExcluded(buckets.inputTokens),
          outputTokens: addExcluded(buckets.outputTokens),
          cacheReadTokens: addExcluded(buckets.cacheReadTokens),
          cacheWriteTokens: addExcluded(buckets.cacheWriteTokens),
          cacheRepaidTokens: addExcluded(buckets.cacheRepaidTokens),
          ...Object.fromEntries(
            CACHE_REPAID_GROUP_COLUMNS.map((column) => [
              column,
              addExcluded(buckets[column]),
            ])
          ),
          inputTotalTokens: sql`${storedInputTotalTokens} + ${excluded(buckets.inputTotalTokens)}`,
          reasoningTokens: sql`coalesce(${buckets.reasoningTokens}, 0) + ${excluded(buckets.reasoningTokens)}`,
          totalTokens: sql`coalesce(${buckets.totalTokens}, ${storedInputTotalTokens} + ${buckets.outputTokens}) + ${excluded(buckets.totalTokens)}`,
          lastRequestAt: sql`max(${buckets.lastRequestAt}, ${excluded(buckets.lastRequestAt)})`,
        },
      });
    statements.push(statement);
  }
  // The buffer retries the whole flush, so every chunk must commit together.
  const [first, ...rest] = statements;
  if (first) {
    await database.batch([first, ...rest]);
  }
};

export const recordRequestUsage = (
  database: Database,
  input: RecordRequestUsageInput
): Promise<void> => upsertUsageRows(database, [buildRequestUsageRow(input)]);

export const recordTokenUsage = (
  database: Database,
  input: RecordTokenUsageInput
): Promise<void> => upsertUsageRows(database, [buildTokenUsageRow(input)]);

type ApiKeyUsageSummary = AveragedUsageTotals & {
  apiKeyId: string;
  providers: UsageProviderSummary[];
};

export const listApiKeyUsageSummaries = async (
  database: Database,
  sinceMs: number
): Promise<ApiKeyUsageSummary[]> => {
  const sinceBucket = toUsageBucketStart(toNonNegativeInteger(sinceMs));

  const [totalsRows, providerRows] = await database.batch([
    database
      .select({
        groupKey: requestUsageBuckets.apiKeyId,
        ...selectUsageTotals(requestUsageBuckets),
      })
      .from(requestUsageBuckets)
      .where(gte(requestUsageBuckets.bucketStart, sinceBucket))
      .groupBy(requestUsageBuckets.apiKeyId),
    database
      .select({
        groupKey: requestUsageBuckets.apiKeyId,
        provider: requestUsageBuckets.provider,
        ...selectUsageCounterSums(requestUsageBuckets),
        ...selectUsageTokenSums(requestUsageBuckets),
      })
      .from(requestUsageBuckets)
      .where(gte(requestUsageBuckets.bucketStart, sinceBucket))
      .groupBy(requestUsageBuckets.apiKeyId, requestUsageBuckets.provider),
  ]);

  return summarizeGroupedUsageRows({
    totalsRows,
    providerRows,
  }).map((summary) => ({
    apiKeyId: summary.groupKey,
    ...summary.totals,
    providers: summary.providers,
  }));
};

type ApiKeyUsageDetail = {
  apiKeyId: string;
  totals: AveragedUsageTotals;
  accounts: (AveragedUsageTotals & {
    providerAccountId: string;
    provider: Provider;
  })[];
  endpoints: UsageEndpointBreakdown[];
  models: UsageModelBreakdown[];
  buckets: UsageBucketRow[];
};

export const getApiKeyUsageDetail = async (
  database: Database,
  apiKeyId: string,
  sinceMs: number
): Promise<ApiKeyUsageDetail | null> => {
  const sinceBucket = toUsageBucketStart(toNonNegativeInteger(sinceMs));
  const windowFilter = and(
    eq(requestUsageBuckets.apiKeyId, apiKeyId),
    gte(requestUsageBuckets.bucketStart, sinceBucket)
  );

  const [
    keyRows,
    totalsRows,
    accountRows,
    endpointRows,
    modelRows,
    bucketRows,
  ] = await database.batch([
    database
      .select({ id: apiKeys.id })
      .from(apiKeys)
      .where(eq(apiKeys.id, apiKeyId))
      .limit(1),
    database
      .select(selectUsageTotals(requestUsageBuckets))
      .from(requestUsageBuckets)
      .where(windowFilter),
    database
      .select({
        providerAccountId: requestUsageBuckets.providerAccountId,
        provider: requestUsageBuckets.provider,
        ...selectUsageTotals(requestUsageBuckets),
      })
      .from(requestUsageBuckets)
      .where(windowFilter)
      .groupBy(
        requestUsageBuckets.providerAccountId,
        requestUsageBuckets.provider
      ),
    ...usageDetailQueries(database, windowFilter),
  ]);

  if (!keyRows.length) {
    return null;
  }

  const accounts = accountRows
    .map((row) => ({
      providerAccountId: row.providerAccountId,
      provider: row.provider,
      ...averageUsageRow(row),
    }))
    .sort(
      (left, right) =>
        right.requestCount - left.requestCount ||
        (right.lastRequestAt ?? 0) - (left.lastRequestAt ?? 0)
    );

  return {
    apiKeyId,
    totals: averageUsageRow(totalsRows[0]),
    accounts,
    endpoints: mapEndpointUsageRows(endpointRows),
    models: mapModelUsageRows(modelRows),
    buckets: mapUsageBucketRows(bucketRows),
  };
};
