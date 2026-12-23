import { and, asc, eq, inArray } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import { toNonNegativeInteger } from "../../utils/number";
import type { Database } from "../index";
import { apiKeys, providerAccounts, type Provider } from "../schema";
import {
  DAY_MS,
  toUtcDayStart,
  usage,
  usageBucketOf,
  usageRows,
} from "./usage-ranges";
import { resolveUsageRanges } from "./usage-rollups";
import { groupByUnindexed, usageTokenSums, usageTotals } from "./usage-shared";

type DailyUsageCounts = {
  requestCount: number;
  inputTokens: number;
  inputTotalTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
};

type DailyUsage = {
  totals: DailyUsageCounts;
  daily: (DailyUsageCounts & { date: string; dayStart: number })[];
};

type DailyWindow = { days: number; now: number; utcOffsetMinutes?: number };

const emptyCounts = (): DailyUsageCounts => ({
  requestCount: 0,
  inputTokens: 0,
  inputTotalTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 0,
});

const COUNT_FIELDS = Object.keys(emptyCounts()) as (keyof DailyUsageCounts)[];

// The last days of the time zone, today included.
export const resolveDailyWindow = (input: DailyWindow) => {
  const offsetMs = (input.utcOffsetMinutes ?? 0) * 60_000;
  const until = toUtcDayStart(input.now + offsetMs) + DAY_MS - offsetMs;
  return { since: until - input.days * DAY_MS, until, offsetMs };
};

type DailyFilter = DailyWindow & {
  apiKeyIds?: readonly string[];
  accountIds?: readonly string[];
  provider?: Provider;
};

const oneOf = (column: SQLiteColumn, ids: readonly string[] | undefined) =>
  ids ? inArray(column, [...ids]) : undefined;

const accountsQuery = (database: Database, input: DailyFilter) =>
  database
    .select({ id: providerAccounts.id, provider: providerAccounts.provider })
    .from(providerAccounts)
    .where(
      and(
        oneOf(providerAccounts.id, input.accountIds),
        input.provider
          ? eq(providerAccounts.provider, input.provider)
          : undefined
      )
    )
    .orderBy(asc(providerAccounts.createdAt), asc(providerAccounts.id));

type DayRow = Record<keyof DailyUsageCounts | "dayStart", unknown>;

// Adds the rows up per ID. IDs without usage get zeros, and so do days.
const foldDays = <Row extends DayRow>(
  rows: readonly Row[],
  idOf: (row: Row) => string,
  input: DailyWindow
): ((id: string) => DailyUsage) => {
  const { since, offsetMs } = resolveDailyWindow(input);
  const emptyUsage = (): DailyUsage => ({
    totals: emptyCounts(),
    daily: Array.from({ length: input.days }, (_, index) => {
      const dayStart = since + index * DAY_MS;
      return {
        date: new Date(dayStart + offsetMs).toISOString().slice(0, 10),
        dayStart,
        ...emptyCounts(),
      };
    }),
  });

  const usageById = new Map<string, DailyUsage>();
  for (const row of rows) {
    const id = idOf(row);
    const usageOfId = usageById.get(id) ?? emptyUsage();
    usageById.set(id, usageOfId);
    const { totals, daily } = usageOfId;
    const day = daily[(toNonNegativeInteger(row.dayStart) - since) / DAY_MS];
    for (const field of COUNT_FIELDS) {
      const count = toNonNegativeInteger(row[field]);
      totals[field] += count;
      if (day) day[field] += count;
    }
  }
  return (id) => usageById.get(id) ?? emptyUsage();
};

const readWindow = async (database: Database, input: DailyFilter) => {
  const { since, until, offsetMs } = resolveDailyWindow(input);
  const ranges = await resolveUsageRanges(database, { from: since, until });
  const dayStart = usageBucketOf(DAY_MS, offsetMs);
  return {
    dayStart,
    counts: {
      dayStart,
      requestCount: usageTotals.requestCount,
      ...usageTokenSums,
    },
    rows: usageRows(ranges, (table) =>
      and(
        oneOf(table.apiKeyId, input.apiKeyIds),
        oneOf(table.providerAccountId, input.accountIds),
        input.provider ? eq(table.provider, input.provider) : undefined
      )
    ),
  };
};

type AccountDays = {
  providerAccountId: string;
  provider: Provider;
} & DailyUsage;

export const listDailyAccountUsage = async (
  database: Database,
  input: Omit<DailyFilter, "apiKeyIds">
): Promise<AccountDays[]> => {
  const { dayStart, counts, rows } = await readWindow(database, input);
  const [accounts, days] = await database.batch([
    accountsQuery(database, input),
    database
      .select({ providerAccountId: usage.providerAccountId, ...counts })
      .from(rows)
      .groupBy(groupByUnindexed(usage.providerAccountId), dayStart),
  ]);
  const usageOf = foldDays(days, (row) => row.providerAccountId, input);
  return accounts.map(({ id, provider }) => ({
    providerAccountId: id,
    provider,
    ...usageOf(id),
  }));
};

export const listDailyUsage = async (
  database: Database,
  input: Omit<DailyFilter, "provider">
): Promise<{
  keys: ({ apiKeyId: string; label: string | null } & DailyUsage)[];
  accounts: AccountDays[];
}> => {
  const { dayStart, counts, rows } = await readWindow(database, input);
  const [keys, accounts, days] = await database.batch([
    database
      .select({ id: apiKeys.id, label: apiKeys.label })
      .from(apiKeys)
      .where(oneOf(apiKeys.id, input.apiKeyIds))
      .orderBy(asc(apiKeys.createdAt), asc(apiKeys.id)),
    accountsQuery(database, input),
    database
      .select({
        apiKeyId: usage.apiKeyId,
        providerAccountId: usage.providerAccountId,
        ...counts,
      })
      .from(rows)
      .groupBy(
        groupByUnindexed(usage.apiKeyId),
        groupByUnindexed(usage.providerAccountId),
        dayStart
      ),
  ]);
  const usageOfKey = foldDays(days, (row) => row.apiKeyId, input);
  const usageOfAccount = foldDays(days, (row) => row.providerAccountId, input);
  return {
    keys: keys.map(({ id, label }) => ({
      apiKeyId: id,
      label,
      ...usageOfKey(id),
    })),
    accounts: accounts.map(({ id, provider }) => ({
      providerAccountId: id,
      provider,
      ...usageOfAccount(id),
    })),
  };
};
