import { eq } from "drizzle-orm";

import type { Database } from "../index";
import { providerAccounts } from "../schema";
import { resolveUsageRanges } from "./usage-rollups";
import {
  byRequestsThenRecency,
  groupUsageBy,
  summarizeEndpoints,
  summarizeModels,
  summarizeUsageBy,
  sumUsage,
  usageGroupsQuery,
  type AveragedUsageTotals,
  type UsageEndpointBreakdown,
  type UsageGroup,
  type UsageModelBreakdown,
  type UsageProviderSummary,
} from "./usage-shared";

type ProviderAccountUsageSummary = AveragedUsageTotals & {
  providerAccountId: string;
  providers: UsageProviderSummary[];
};

export const summarizeProviderAccountUsage = (
  groups: readonly UsageGroup[]
): ProviderAccountUsageSummary[] =>
  summarizeUsageBy(groups, "providerAccountId").map(
    ({ groupKey, ...usage }) => ({ providerAccountId: groupKey, ...usage })
  );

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
  const ranges = await resolveUsageRanges(database, { from: sinceMs });
  const [accountRows, groups] = await database.batch([
    database
      .select({ id: providerAccounts.id })
      .from(providerAccounts)
      .where(eq(providerAccounts.id, providerAccountId))
      .limit(1),
    usageGroupsQuery(database, ranges, (table) =>
      eq(table.providerAccountId, providerAccountId)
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
