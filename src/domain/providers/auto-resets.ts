import type { Database } from "../../db";
import { listAutoResetAccounts } from "../../db/repositories/reset-spends";
import { errorLogFields, logInfo, logWarn } from "../../utils/log";
import {
  getCachedProviderAccountQuota,
  isTrackingAccount,
  limitsClearedBy,
  reloadCodexQuota,
  type TrackingAccount,
} from "./provider-account-tracking";
import {
  offeredReset,
  ResetSpendConflict,
  spendSavedReset,
} from "./reset-spends";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const CHECK_INTERVAL_MS = MINUTE_MS;
// A full limit that clears by itself sooner than this isn't worth a reset.
const WORTH_WAITING_MS = 6 * HOUR_MS;
// How long before it expires a reset is used rather than lost.
const EXPIRING_MS = 2 * HOUR_MS;
const RETRY_MS = 10 * MINUTE_MS;
// Claude limits this old may have cleared since. Traffic keeps them current.
const FULL_MAX_AGE_MS = 10 * MINUTE_MS;

type DueReset = { resetId: string; reason: "limit_full" | "expiring" };

// The saved reset to use now, judged from the limits already known.
const dueReset = (account: TrackingAccount, now: number): DueReset | null => {
  const offer = offeredReset(account, now);
  if (!offer) return null;
  const limits = limitsClearedBy(account, offer.clears, now);
  const isFull = ({ percent }: { percent: number }) => percent >= 100;
  // Codex limits are read again before a spend.
  const isRecent = ({ observedAt = 0 }: { observedAt?: number | undefined }) =>
    account.provider === "codex" || observedAt > now - FULL_MAX_AGE_MS;
  if (
    limits.some(
      (limit) =>
        isFull(limit) &&
        isRecent(limit) &&
        (limit.resetsAt ?? 0) - now > WORTH_WAITING_MS
    )
  )
    return { resetId: offer.grantId, reason: "limit_full" };
  // Codex refuses a credit until a limit is full; Claude takes one any time.
  const helps = limits.some(
    (limit) =>
      isFull(limit) || (account.provider === "claude" && limit.percent > 0)
  );
  const endsAt = offer.endsAt ? Date.parse(offer.endsAt) : Number.NaN;
  return helps && endsAt - now <= EXPIRING_MS
    ? { resetId: offer.grantId, reason: "expiring" }
    : null;
};

// Uses saved resets on the accounts that opted in. Every server process runs
// one; the spend record they share lets only one of them send a spend.
export const createAutoResets = (database: Database) => {
  const attemptedAt = new Map<string, number>();

  const checkAccount = async (account: TrackingAccount): Promise<void> => {
    const now = Date.now();
    if ((attemptedAt.get(account.id) ?? 0) > now - RETRY_MS) return;
    let due = dueReset(account, now);
    if (!due) return;
    attemptedAt.set(account.id, now);
    if (account.provider === "codex") {
      // Traffic postpones Codex polls, so the credits and limits may be old.
      await reloadCodexQuota(database, account);
      const quota = getCachedProviderAccountQuota(account);
      due = quota?.error ? null : dueReset(account, Date.now());
      if (!due) return;
    }
    const spent = await spendSavedReset(database, account.id, due.resetId, {
      automatic: true,
    });
    logInfo("reset_used_automatically", {
      provider: account.provider,
      providerAccountId: account.id,
      reason: due.reason,
      outcome: spent?.outcome ?? "not_available",
    });
  };

  return async (signal?: AbortSignal): Promise<void> => {
    for (const account of await listAutoResetAccounts(database)) {
      if (signal?.aborted) return;
      if (!isTrackingAccount(account)) continue;
      try {
        await checkAccount(account);
      } catch (error) {
        // Another process got there first, or the account opted out meanwhile.
        if (error instanceof ResetSpendConflict) continue;
        logWarn("reset_auto_use_failed", {
          provider: account.provider,
          providerAccountId: account.id,
          ...errorLogFields(error),
        });
      }
    }
  };
};

// The returned stop waits for a spend in flight, so its outcome is recorded.
export const scheduleAutoResets = (
  database: Database
): (() => Promise<void>) => {
  const controller = new AbortController();
  const check = createAutoResets(database);
  let running: Promise<void> | null = null;
  const checks = setInterval(() => {
    running ??= check(controller.signal)
      .catch((error: unknown) => {
        logWarn("reset_auto_use_failed", errorLogFields(error));
      })
      .finally(() => {
        running = null;
      });
  }, CHECK_INTERVAL_MS);
  checks.unref();

  return async () => {
    clearInterval(checks);
    controller.abort();
    await running;
  };
};
