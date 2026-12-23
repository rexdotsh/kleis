import { and, eq, gte } from "drizzle-orm";

import { toNonNegativeInteger } from "../../utils/number";
import type { Database } from "../index";
import { providerAccounts, requestUsageBuckets } from "../schema";
import {
  byRequestsThenRecency,
  groupUsageBy,
  listUsageGroups,
  summarizeEndpoints,
  summarizeModels,
  summarizeUsageBy,
  sumUsage,
  toUsageBucketStart,
  usageGroupsQuery,
  type AveragedUsageTotals,
  type UsageEndpointBreakdown,
  type UsageModelBreakdown,
  type UsageProviderSummary,
} from "./usage-shared";

type ProviderAccountUsageSummary = AveragedUsageTotals & {
  providerAccountId: string;
  providers: UsageProviderSummary[];
};

export const listProviderAccountUsageSummaries = async (
  database: Database,
  sinceMs: number
): Promise<ProviderAccountUsageSummary[]> =>
  summarizeUsageBy(
    await listUsageGroups(database, sinceMs),
    "providerAccountId"
  ).map(({ groupKey, ...usage }) => ({
    providerAccountId: groupKey,
    ...usage,
  }));

type ProviderAccountUsageDetail = {
  providerAccountId: string;
  totals: AveragedUsageTotals;
  apiKeys: (AveragedUsageTotals & { apiKeyId: string })[];
  endpoints: UsageEndpointBreakdown[];
  models: UsageModelBreakdown[];
};

export const getProviderAccountUsageDetail = async (
  database: Database,
  providerAccountId: string,
  sinceMs: number
): Promise<ProviderAccountUsageDetail | null> => {
  const [accountRows, groups] = await database.batch([
    database
      .select({ id: providerAccounts.id })
      .from(providerAccounts)
      .where(eq(providerAccounts.id, providerAccountId))
      .limit(1),
    usageGroupsQuery(
      database,
      and(
        eq(requestUsageBuckets.providerAccountId, providerAccountId),
        gte(
          requestUsageBuckets.bucketStart,
          toUsageBucketStart(toNonNegativeInteger(sinceMs))
        )
      )
    ),
  ]);

  if (!accountRows.length) {
    return null;
  }

  return {
    providerAccountId,
    totals: sumUsage(groups),
    apiKeys: groupUsageBy(groups, (row) => [row.apiKeyId])
      .map((rows) => ({ apiKeyId: rows[0].apiKeyId, ...sumUsage(rows) }))
      .sort(byRequestsThenRecency),
    endpoints: summarizeEndpoints(groups),
    models: summarizeModels(groups),
  };
};
