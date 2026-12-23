import { and, eq, getTableColumns, gte, lt, sql } from "drizzle-orm";

import type { ProxyEndpoint } from "../../providers/proxy-endpoints";
import {
  classifyRequestOutcome,
  type UsageRequestSource,
} from "../../usage/request-outcome";
import { PROMPT_CACHE_MISS_GROUPS } from "../../usage/prompt-cache";
import type { TokenUsage } from "../../usage/token-usage";
import { toNonNegativeInteger } from "../../utils/number";
import type { Database } from "../index";
import {
  apiKeys,
  requestUsageBuckets,
  usageQuarterHours,
  usageWriters,
  type Provider,
} from "../schema";
import {
  byRequestsThenRecency,
  CACHE_REPAID_COLUMNS,
  CACHE_REPAID_GROUP_COLUMNS,
  groupUsageBy,
  summarizeEndpoints,
  summarizeModels,
  summarizeUsageBy,
  sumUsage,
  toQuarterHourStart,
  toUsageBucketStart,
  usageGroupsQuery,
  type AveragedUsageTotals,
  type CacheRepaidColumn,
  type UsageEndpointBreakdown,
  type UsageGroup,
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

export type UsageBucketWrite = Omit<
  typeof requestUsageBuckets.$inferInsert,
  "rolledUpAmount"
> & {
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

type UsageTable = typeof requestUsageBuckets | typeof usageQuarterHours;

// Names one batch of one writer. A batch must keep its rows and sequence every
// time it is sent, and later batches need higher sequences.
export type UsageBatchId = { writerId: string; sequence: number };

const USAGE_UPSERT_BATCH_SIZE = 100;
// A batch must not be resent when it is older than this. Its writer's row, which
// tells whether it was committed, is kept for much longer.
export const USAGE_BATCH_MAX_AGE_MS = 86_400_000;
const WRITER_RETENTION_MS = 7 * USAGE_BATCH_MAX_AGE_MS;
const excluded = (column: { name: string }) =>
  sql.raw(`excluded."${column.name}"`);
const addExcluded = (column: { name: string }) =>
  sql`${column} + ${excluded(column)}`;

// Check existence inside the write: streams can finish after key deletion,
// but rotated and revoked keys still own their usage. INSERT ... SELECT
// expects values in table order, not the row builder's order.
const uncommittedRowsForExistingKeys = (
  table: UsageTable,
  rows: readonly Record<string, unknown>[],
  batch: UsageBatchId
) => {
  const fields = Object.entries(getTableColumns(table));
  const columns = fields.map(([, column]) => sql.identifier(column.name));
  const values = rows.map((row) => sql`${fields.map(([field]) => row[field])}`);
  return sql`
    with incoming ${columns} as (values ${sql.join(values, sql`, `)})
    select * from incoming
    where api_key_id in (select ${apiKeys.id} from ${apiKeys})
      and not exists (
        select 1 from ${usageWriters}
        where ${usageWriters.id} = ${batch.writerId}
          and ${usageWriters.sequence} >= ${batch.sequence}
      )
  `;
};

// Adds each row to its bucket. Rows from before the token columns existed
// derive their totals from the legacy input and cache columns.
const upsertStatement = (
  database: Database,
  table: UsageTable,
  rows: readonly Record<string, unknown>[],
  batch: UsageBatchId
) => {
  const storedInputTotalTokens = sql`coalesce(${table.inputTotalTokens}, ${table.inputTokens} + ${table.cacheReadTokens} + ${table.cacheWriteTokens})`;
  return database
    .insert(table)
    .select(uncommittedRowsForExistingKeys(table, rows, batch))
    .onConflictDoUpdate({
      target: [
        table.bucketStart,
        table.apiKeyId,
        table.providerAccountId,
        table.provider,
        table.endpoint,
        table.model,
      ],
      set: {
        requestCount: addExcluded(table.requestCount),
        successCount: addExcluded(table.successCount),
        clientErrorCount: addExcluded(table.clientErrorCount),
        serverErrorCount: addExcluded(table.serverErrorCount),
        authErrorCount: addExcluded(table.authErrorCount),
        rateLimitCount: addExcluded(table.rateLimitCount),
        proxyErrorCount: addExcluded(table.proxyErrorCount),
        upstreamErrorCount: addExcluded(table.upstreamErrorCount),
        totalLatencyMs: addExcluded(table.totalLatencyMs),
        maxLatencyMs: sql`max(${table.maxLatencyMs}, ${excluded(table.maxLatencyMs)})`,
        inputTokens: addExcluded(table.inputTokens),
        outputTokens: addExcluded(table.outputTokens),
        cacheReadTokens: addExcluded(table.cacheReadTokens),
        cacheWriteTokens: addExcluded(table.cacheWriteTokens),
        cacheRepaidTokens: addExcluded(table.cacheRepaidTokens),
        ...Object.fromEntries(
          CACHE_REPAID_GROUP_COLUMNS.map((column) => [
            column,
            addExcluded(table[column]),
          ])
        ),
        inputTotalTokens: sql`${storedInputTotalTokens} + ${excluded(table.inputTotalTokens)}`,
        reasoningTokens: sql`coalesce(${table.reasoningTokens}, 0) + ${excluded(table.reasoningTokens)}`,
        totalTokens: sql`coalesce(${table.totalTokens}, ${storedInputTotalTokens} + ${table.outputTokens}) + ${excluded(table.totalTokens)}`,
        lastRequestAt: sql`max(${table.lastRequestAt}, ${excluded(table.lastRequestAt)})`,
        ...("rolledUpAmount" in table
          ? { rolledUpAmount: addExcluded(table.rolledUpAmount) }
          : {}),
      },
    });
};

// Sending the same batch again adds nothing once it has been committed.
export const upsertUsageRows = async (
  database: Database,
  rows: readonly UsageBucketWrite[],
  batch: UsageBatchId
): Promise<void> => {
  const minuteRows = rows.map((row) => ({
    ...row,
    rolledUpAmount:
      row.requestCount +
      row.inputTokens +
      row.outputTokens +
      row.cacheReadTokens +
      row.cacheWriteTokens,
  }));
  const quarterHourRows = rows.map((row) => ({
    ...row,
    bucketStart: toQuarterHourStart(row.bucketStart),
  }));
  const upserts = [];
  for (let start = 0; start < rows.length; start += USAGE_UPSERT_BATCH_SIZE) {
    const end = start + USAGE_UPSERT_BATCH_SIZE;
    upserts.push(
      upsertStatement(
        database,
        requestUsageBuckets,
        minuteRows.slice(start, end),
        batch
      ),
      upsertStatement(
        database,
        usageQuarterHours,
        quarterHourRows.slice(start, end),
        batch
      )
    );
  }
  const [first, ...rest] = upserts;
  if (!first) {
    return;
  }
  const now = Date.now();
  // Every chunk and the writer's sequence commit together: the tables must
  // never disagree, and the sequence says whether all of it was written.
  await database.batch([
    first,
    ...rest,
    database
      .insert(usageWriters)
      .values({ id: batch.writerId, sequence: batch.sequence, updatedAt: now })
      .onConflictDoUpdate({
        target: usageWriters.id,
        set: {
          sequence: sql`max(${usageWriters.sequence}, excluded.sequence)`,
          updatedAt: now,
        },
      }),
    // A new writer clears out the ones that are gone.
    ...(batch.sequence === 1
      ? [
          database
            .delete(usageWriters)
            .where(lt(usageWriters.updatedAt, now - WRITER_RETENTION_MS)),
        ]
      : []),
  ]);
};

const singleBatch = (): UsageBatchId => ({
  writerId: crypto.randomUUID(),
  sequence: 1,
});

export const recordRequestUsage = (
  database: Database,
  input: RecordRequestUsageInput
): Promise<void> =>
  upsertUsageRows(database, [buildRequestUsageRow(input)], singleBatch());

export const recordTokenUsage = (
  database: Database,
  input: RecordTokenUsageInput
): Promise<void> =>
  upsertUsageRows(database, [buildTokenUsageRow(input)], singleBatch());

type ApiKeyUsageSummary = AveragedUsageTotals & {
  apiKeyId: string;
  providers: UsageProviderSummary[];
};

export const summarizeApiKeyUsage = (
  groups: readonly UsageGroup[]
): ApiKeyUsageSummary[] =>
  summarizeUsageBy(groups, "apiKeyId").map(({ groupKey, ...usage }) => ({
    apiKeyId: groupKey,
    ...usage,
  }));

type ApiKeyUsageDetail = {
  apiKeyId: string;
  totals: AveragedUsageTotals;
  accounts: (AveragedUsageTotals & {
    providerAccountId: string;
    provider: Provider;
  })[];
  endpoints: UsageEndpointBreakdown[];
  models: UsageModelBreakdown[];
};

export const getApiKeyUsageDetail = async (
  database: Database,
  apiKeyId: string,
  sinceMs: number
): Promise<ApiKeyUsageDetail | null> => {
  const [keyRows, groups] = await database.batch([
    database
      .select({ id: apiKeys.id })
      .from(apiKeys)
      .where(eq(apiKeys.id, apiKeyId))
      .limit(1),
    usageGroupsQuery(
      database,
      and(
        eq(requestUsageBuckets.apiKeyId, apiKeyId),
        gte(
          requestUsageBuckets.bucketStart,
          toUsageBucketStart(toNonNegativeInteger(sinceMs))
        )
      )
    ),
  ]);

  if (!keyRows.length) {
    return null;
  }

  return {
    apiKeyId,
    totals: sumUsage(groups),
    accounts: groupUsageBy(groups, (row) => [
      row.providerAccountId,
      row.provider,
    ])
      .map((rows) => ({
        providerAccountId: rows[0].providerAccountId,
        provider: rows[0].provider,
        ...sumUsage(rows),
      }))
      .sort(byRequestsThenRecency),
    endpoints: summarizeEndpoints(groups),
    models: summarizeModels(groups),
  };
};
