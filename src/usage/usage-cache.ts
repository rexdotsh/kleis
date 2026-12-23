import type { Database } from "../db";
import { createLookupCache } from "../db/lookup-cache";
import { getProviderAccountUsageDetail } from "../db/repositories/account-usage";
import {
  listDailyAccountUsage,
  listDailyUsage,
  resolveDailyWindow,
} from "../db/repositories/daily-usage";
import { getDashboardUsage } from "../db/repositories/dashboard-usage";
import { getApiKeyUsageDetail } from "../db/repositories/request-usage";
import { toUsageBucketStart } from "../db/repositories/usage-ranges";
import { listUsageGroups } from "../db/repositories/usage-rollups";

// A usage read costs a row per bucket in its window, so views opened
// or refreshed together share one. Key and account writes clear the cache at
// once; new traffic shows up when an entry expires.
const USAGE_CACHE_TTL_MS = 15_000;
const MAX_CACHED_VIEWS = 50;

// Views are keyed by the first minute they read, so a cached view never
// answers for another window and is read again once its window moves on.
const cacheUsage = <Args extends unknown[], View>(
  keyOf: (...args: Args) => unknown[],
  load: (database: Database, ...args: Args) => Promise<View>
) => {
  const cache = createLookupCache<View>(USAGE_CACHE_TTL_MS, MAX_CACHED_VIEWS);
  return (database: Database, ...args: Args): Promise<View> =>
    cache.get(database, JSON.stringify(keyOf(...args)), () =>
      load(database, ...args)
    );
};

export const readUsageGroups = cacheUsage(
  (sinceMs: number) => [toUsageBucketStart(sinceMs)],
  listUsageGroups
);

export const readDashboardUsage = cacheUsage(
  (sinceMs: number, windowMs: number) => [
    toUsageBucketStart(sinceMs),
    toUsageBucketStart(sinceMs - windowMs),
    windowMs,
  ],
  getDashboardUsage
);

export const readApiKeyUsageDetail = cacheUsage(
  (apiKeyId: string, sinceMs: number) => [
    apiKeyId,
    toUsageBucketStart(sinceMs),
  ],
  getApiKeyUsageDetail
);

export const readProviderAccountUsageDetail = cacheUsage(
  (providerAccountId: string, sinceMs: number) => [
    providerAccountId,
    toUsageBucketStart(sinceMs),
  ],
  getProviderAccountUsageDetail
);

export const readDailyUsage = cacheUsage(
  (input: Parameters<typeof listDailyUsage>[1]) => [
    resolveDailyWindow(input),
    input.apiKeyIds ?? null,
    input.accountIds ?? null,
  ],
  listDailyUsage
);

export const readDailyAccountUsage = cacheUsage(
  (input: Parameters<typeof listDailyAccountUsage>[1]) => [
    resolveDailyWindow(input),
    input.accountIds ?? null,
    input.provider ?? null,
  ],
  listDailyAccountUsage
);
