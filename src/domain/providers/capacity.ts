import type { Database } from "../../db";
import {
  HISTORY_MS,
  readCapacityHistory,
} from "../../db/repositories/capacity";
import { providers } from "../../db/schema";
import { weeklyWindows } from "./account-limits";
import { forecastCapacity, type Reading } from "./capacity-forecast";
import {
  getCachedProviderAccountQuota,
  providerAccountSnapshotsRestored,
} from "./provider-account-tracking";

const DAY = 86_400_000;

export const readCapacity = async (database: Database, now: number) => {
  await providerAccountSnapshotsRestored();
  const rows = await readCapacityHistory(database, now);
  const since = now - HISTORY_MS;
  const until = now + 8 * DAY;
  const pools = [];
  for (const provider of providers) {
    const accounts = rows.filter((row) => row.provider === provider);
    if (!accounts.length) continue;
    let needsSignIn = 0;
    const families = new Map<string, Map<string, Reading[]>>();
    for (const account of accounts) {
      if (
        account.lastRefreshStatus === "reauthorize" ||
        (provider === "claude" && account.expiresAt <= now)
      ) {
        needsSignIn++;
        continue;
      }
      const { id, samples } = account;
      const quota = getCachedProviderAccountQuota(account);
      if (!quota?.fetchedAt || quota.data.provider !== provider) continue;
      const at = Math.min(now, quota.fetchedAt);
      for (const { family, used, reset } of weeklyWindows(quota.data, at)) {
        const series = families.get(family) ?? new Map<string, Reading[]>();
        const readings = [];
        for (const sample of samples) {
          if (sample.at >= at) continue;
          const window = sample.windows.find((w) => w.family === family);
          if (window)
            readings.push({
              at: sample.at,
              used: window.used,
              reset: window.reset,
            });
        }
        readings.push({ at, used, reset });
        series.set(id, readings);
        families.set(family, series);
      }
    }
    pools.push({
      provider,
      enabled: accounts.length,
      needsSignIn,
      families: [...families].map(([name, series]) => ({
        name,
        ...forecastCapacity(series, now, since, until),
      })),
    });
  }
  return { since, now, until, pools };
};
