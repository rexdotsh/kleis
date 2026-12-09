import type { Database } from "../../db";
import { listProviderAccounts } from "../../db/repositories/provider-accounts";
import { errorLogFields, hashLogId, logInfo, logWarn } from "../../utils/log";
import { refreshProviderAccount } from "./provider-service";

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_REFRESH_INTERVAL_HOURS = 24;
const CHECK_INTERVAL_MS = HOUR_MS;
const FIRST_CHECK_DELAY_MS = 60_000;

const isRefreshInProgressError = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("already in progress");

// Requests only refresh the account they route to, so an account no key
// routes to would otherwise keep its refresh token unused until it goes stale.
export const refreshDueProviderAccounts = async (
  database: Database,
  input: { now: number; intervalMs: number; signal?: AbortSignal }
): Promise<{ due: number; refreshed: number; failed: number }> => {
  const refreshedBefore = input.now - input.intervalMs;
  // Claude sign-ins last a year and a refresh would revoke them.
  const due = (await listProviderAccounts(database)).filter(
    (account) =>
      account.provider !== "claude" &&
      account.lastRefreshStatus !== "reauthorize" &&
      (account.lastRefreshAt ?? account.createdAt) < refreshedBefore
  );
  let refreshed = 0;
  let failed = 0;
  for (const account of due) {
    if (input.signal?.aborted) {
      break;
    }
    try {
      const result = await refreshProviderAccount(
        database,
        account.id,
        Date.now(),
        { force: true, ifRefreshedBefore: refreshedBefore }
      );
      if (result) {
        refreshed += 1;
      }
    } catch (error) {
      if (isRefreshInProgressError(error)) {
        continue;
      }
      failed += 1;
      logWarn("provider_scheduled_refresh_failed", {
        provider: account.provider,
        providerAccountIdHash: hashLogId(account.id),
        ...errorLogFields(error),
      });
    }
  }
  if (due.length > 0) {
    logInfo("provider_scheduled_refresh", {
      due: due.length,
      refreshed,
      failed,
    });
  }
  return { due: due.length, refreshed, failed };
};

const readRefreshIntervalHours = (): number => {
  const configured = process.env.PROVIDER_REFRESH_INTERVAL_HOURS?.trim();
  if (!configured) {
    return DEFAULT_REFRESH_INTERVAL_HOURS;
  }
  const hours = Number(configured);
  if (Number.isFinite(hours) && hours >= 0) {
    return hours;
  }
  logWarn("provider_refresh_interval_invalid", {
    value: configured,
    fallbackHours: DEFAULT_REFRESH_INTERVAL_HOURS,
  });
  return DEFAULT_REFRESH_INTERVAL_HOURS;
};

// Checks hourly so restarts and deploys don't push a due refresh back. The
// returned stop waits for the account being refreshed, so a rotated refresh
// token is saved before the process exits.
export const scheduleProviderAccountRefresh = (
  database: Database
): (() => Promise<void>) => {
  const intervalHours = readRefreshIntervalHours();
  if (intervalHours === 0) {
    logInfo("provider_scheduled_refresh_disabled");
    return () => Promise.resolve();
  }

  const controller = new AbortController();
  let running: Promise<void> | null = null;
  const check = (): void => {
    running ??= refreshDueProviderAccounts(database, {
      now: Date.now(),
      intervalMs: intervalHours * HOUR_MS,
      signal: controller.signal,
    })
      .then(() => undefined)
      .catch((error: unknown) => {
        logWarn("provider_scheduled_refresh_failed", errorLogFields(error));
      })
      .finally(() => {
        running = null;
      });
  };
  const firstCheck = setTimeout(check, FIRST_CHECK_DELAY_MS);
  firstCheck.unref();
  const checks = setInterval(check, CHECK_INTERVAL_MS);
  checks.unref();

  return async () => {
    clearTimeout(firstCheck);
    clearInterval(checks);
    controller.abort();
    await running;
  };
};
