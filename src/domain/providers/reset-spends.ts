import type { Database } from "../../db";
import {
  findProviderAccountById,
  type ProviderAccountRecord,
} from "../../db/repositories/provider-accounts";
import {
  settleResetSpend,
  startResetSpend,
} from "../../db/repositories/reset-spends";
import { claimClaudeResetCredit } from "../../providers/account-tracking/claude";
import {
  type ClaudeResetClaimResult,
  type ClaudeResetSummary,
  summarizeClaudeResets,
} from "../../providers/account-tracking/claude-resets";
import {
  type CodexUsageStatus,
  consumeCodexResetCredit,
} from "../../providers/account-tracking/codex";
import { AccountTrackingHttpError } from "../../providers/account-tracking/http";
import { errorLogFields, logWarn } from "../../utils/log";
import {
  claudeResetLimitUsage,
  getCachedProviderAccountQuota,
  invalidateResetCredits,
  isTrackingAccount,
  peekClaudeResetCredits,
  peekCodexResetCredits,
  reloadCodexQuota,
  resolveAccount,
  retryAfter401,
  scheduleConfirmingRead,
  type TrackingAccount,
} from "./provider-account-tracking";

// Resets are only offered, or refused, on reads this recent.
const READ_MAX_AGE_MS = 10 * 60_000;
// Any spend on the account within this time, by hand or by any process, holds
// back an automatic one.
const AUTOMATIC_SPACING_MS = 60 * 60_000;

export class ResetSpendConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResetSpendConflict";
  }
}

export class ResetSpendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResetSpendError";
  }
}

const conflictMessages = {
  in_progress: "A reset is already in progress for this account.",
  stale: "Waiting for the next limits check before another reset can be used.",
  not_current: "That reset is no longer available.",
  nothing_to_reset:
    "Nothing to reset yet: Codex only uses a credit once you hit a limit. No credit was spent.",
} as const;

const conflict = (reason: keyof typeof conflictMessages) =>
  new ResetSpendConflict(conflictMessages[reason]);

// Answered before anything is spent. A 409 or 429 may mean another request
// with this reset is still being processed.
const isRefusal = (error: unknown): boolean =>
  error instanceof AccountTrackingHttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 409 &&
  error.status !== 429;

// Sends one spend, checked against discovery data read at `observedAt`. An
// unknown outcome, or an answer `settles` rejects, stays pending until it
// expires; the next limits check then shows what happened. Cached limits and
// resets are dropped unless the answer says nothing changed.
const spendReset = async <T>(
  database: Database,
  account: TrackingAccount,
  itemId: string,
  observedAt: number,
  send: (requestId: string) => Promise<T>,
  settles: (result: T) => boolean,
  unchanged: (result: T) => boolean
): Promise<T> => {
  const started = await startResetSpend(
    database,
    { provider: account.provider, providerAccountId: account.id, itemId },
    observedAt
  );
  if ("blocked" in started) throw conflict(started.blocked);
  const settle = (status: "completed" | "failed") =>
    settleResetSpend(database, started.requestId, status).catch(
      (error: unknown) =>
        logWarn("reset_spend_record_failed", {
          providerAccountId: account.id,
          ...errorLogFields(error),
        })
    );
  let result: { value: T } | null = null;
  try {
    result = { value: await send(started.requestId) };
    if (settles(result.value)) await settle("completed");
    return result.value;
  } catch (error) {
    if (!isRefusal(error)) {
      throw new ResetSpendError(
        "Couldn't confirm the reset. It may have been used; the next limits check will show it."
      );
    }
    await settle("failed");
    throw new ResetSpendError(
      `${error instanceof Error ? error.message : "Reset refused"}. Nothing was used.`
    );
  } finally {
    if (!(result && unchanged(result.value))) invalidateResetCredits(account);
  }
};

type CodexLimit = Pick<
  CodexUsageStatus,
  "allowed" | "limitReached" | "primaryWindow" | "secondaryWindow"
>;

// Codex spends a credit only when a limit is hit and answers
// "nothing_to_reset" otherwise. True only when a recent full read of the
// limits shows every limit clear; anything unknown leaves it to Codex.
const codexHasNothingToReset = (
  account: TrackingAccount,
  now = Date.now()
): boolean => {
  const data = getCachedProviderAccountQuota(account)?.data;
  if (data?.provider !== "codex" || !data.status) return false;
  const { status } = data;
  if ((data.statusObservedAt ?? 0) < now - READ_MAX_AGE_MS) return false;
  const clear = (limit: Partial<CodexLimit>) =>
    limit.allowed !== false &&
    limit.limitReached === false &&
    [limit.primaryWindow, limit.secondaryWindow].every(
      (window) =>
        !window ||
        (window.usedPercent !== null &&
          (window.usedPercent < 100 ||
            (window.resetAt !== null && window.resetAt * 1000 <= now)))
    );
  return (
    status.rateLimitReachedType === null &&
    [status, ...status.additionalRateLimits].every(clear)
  );
};

const expiryOf = ({ expiresAt }: { expiresAt?: string | null }): number => {
  const expiry = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  return Number.isNaN(expiry) ? Number.POSITIVE_INFINITY : expiry;
};

// Codex reset credits in the shape of Claude's saved resets, soonest to expire
// first; null when unknown.
export const describeCodexResets = (account: ProviderAccountRecord) => {
  if (!isTrackingAccount(account) || account.provider !== "codex") return null;
  const data = getCachedProviderAccountQuota(account)?.data;
  if (data?.provider !== "codex") return null;
  const listed = data.resetCredits?.credits ?? [];
  const reported =
    data.resetCredits?.availableCount ?? data.status?.resetCreditsAvailable;
  if (!data.resetCredits && typeof reported !== "number") return null;
  const now = Date.now();
  const credits = listed
    .filter((credit) => credit.status === "available" && expiryOf(credit) > now)
    .sort((a, b) => expiryOf(a) - expiryOf(b));
  const expiries: { endsAt: string | null; count: number }[] = [];
  for (const credit of credits) {
    const endsAt = credit.expiresAt ?? null;
    const last = expiries.at(-1);
    if (last && last.endsAt === endsAt) last.count++;
    else expiries.push({ endsAt, count: 1 });
  }
  const saved = listed.length ? credits.length : Math.max(0, reported ?? 0);
  const [next] = credits;
  const clears =
    next?.resetType === "codex_rate_limits" ? ["primary", "secondary"] : [];
  let unavailable: "none_left" | "requires_limit" | "checking" | null = null;
  if (!saved) unavailable = "none_left";
  else if (codexHasNothingToReset(account, now)) unavailable = "requires_limit";
  else if (!next) unavailable = "checking";
  return {
    saved,
    nextEndsAt: next?.expiresAt ?? null,
    expiries,
    clears,
    offer:
      next && !unavailable
        ? { grantId: next.id, clears, endsAt: next.expiresAt ?? null }
        : null,
    unavailable,
  };
};

// The spend record refuses a spend when another settled after this time.
const spentSince = (observedAt: number, automatic: boolean): number =>
  automatic
    ? Math.min(observedAt, Date.now() - AUTOMATIC_SPACING_MS)
    : observedAt;

const redeemCodexResetCredit = async (
  database: Database,
  account: TrackingAccount,
  creditId: string,
  automatic: boolean
) => {
  const credits = peekCodexResetCredits(account);
  if (!credits) throw conflict("stale");
  if (
    !credits.credits.some(
      (credit) => credit.id === creditId && credit.status === "available"
    )
  ) {
    throw conflict("not_current");
  }
  if (codexHasNothingToReset(account)) throw conflict("nothing_to_reset");
  const redeemed = (code: string) =>
    code === "reset" || code === "already_redeemed";
  const result = await spendReset(
    database,
    account,
    creditId,
    spentSince(credits.observedAt ?? 0, automatic),
    (redeemRequestId) =>
      retryAfter401(database, account, (current) =>
        consumeCodexResetCredit({
          accessToken: current.accessToken,
          accountId: current.accountId,
          redeemRequestId,
          creditId,
        })
      ),
    ({ code }) =>
      redeemed(code) || code === "no_credit" || code === "nothing_to_reset",
    ({ code }) => code === "nothing_to_reset"
  ).catch(async (error: unknown) => {
    await reloadCodexQuota(database, account);
    throw error;
  });
  if (result.code === "nothing_to_reset") return result;
  await reloadCodexQuota(database, account);
  if (redeemed(result.code)) scheduleConfirmingRead(database, account);
  return result;
};

const claudeSummary = (
  account: TrackingAccount,
  now = Date.now(),
  maxAgeMs = READ_MAX_AGE_MS
): ClaudeResetSummary | "checking" | null => {
  const credits = peekClaudeResetCredits(account);
  if (!credits) return null;
  if (credits.observedAt < now - maxAgeMs) return "checking";
  return summarizeClaudeResets(
    credits.status,
    claudeResetLimitUsage(account, credits, now),
    now
  );
};

export type ClaudeResetsView = Omit<ClaudeResetSummary, "unavailable"> & {
  unavailable: ClaudeResetSummary["unavailable"] | "checking";
};

// What the admin shows for an account's saved resets; null when unknown.
export const describeClaudeResets = (
  account: ProviderAccountRecord
): ClaudeResetsView | null => {
  if (!isTrackingAccount(account) || account.provider !== "claude") return null;
  const summary = claudeSummary(account);
  return summary === "checking"
    ? {
        saved: 0,
        nextEndsAt: null,
        expiries: [],
        clears: [],
        ineligibleReason: null,
        offer: null,
        unavailable: "checking",
      }
    : summary;
};

const UNCONFIRMED_REASONS = new Set([
  "stamp_indeterminate",
  "reset_unconfirmed",
]);

const isConfirmed = ({ result, reason }: ClaudeResetClaimResult): boolean =>
  result !== "unavailable" && !UNCONFIRMED_REASONS.has(reason ?? "");

// The reset an automatic spend would use. Claude is only polled while someone
// looks at the admin, so its last known resets count however old they are:
// Claude refuses one that is gone, and the spend record knows of Kleis's own.
export const offeredReset = (account: TrackingAccount, now: number) => {
  if (account.provider === "codex")
    return describeCodexResets(account)?.offer ?? null;
  const summary = claudeSummary(account, now, Number.POSITIVE_INFINITY);
  return summary === "checking" ? null : (summary?.offer ?? null);
};

const claimClaudeReset = async (
  database: Database,
  account: TrackingAccount,
  grantId: string,
  automatic: boolean
) => {
  const organizationUuid =
    account.metadata?.provider === "claude"
      ? account.metadata.organizationUuid
      : null;
  if (!organizationUuid) {
    throw new ResetSpendConflict(
      "This account's Claude organization isn't known. Reconnect the account."
    );
  }
  const credits = peekClaudeResetCredits(account);
  if (!credits || (!automatic && claudeSummary(account) === "checking"))
    throw conflict("stale");
  if (offeredReset(account, Date.now())?.grantId !== grantId)
    throw conflict("not_current");
  const claim = await spendReset(
    database,
    account,
    grantId,
    spentSince(credits.observedAt, automatic),
    (requestId) =>
      retryAfter401(database, account, (current) =>
        claimClaudeResetCredit({
          accessToken: current.accessToken,
          organizationUuid,
          grantId,
          requestId,
        })
      ),
    isConfirmed,
    ({ result }) => result === "not_limited"
  );
  if (claim.result === "reset" && isConfirmed(claim)) {
    scheduleConfirmingRead(database, account);
  }
  return claim;
};

export type ResetOutcome =
  | "used"
  | "already_used"
  | "nothing_to_reset"
  | "cooldown"
  | "not_available"
  | "unconfirmed";

const codexOutcomes: Record<string, ResetOutcome> = {
  reset: "used",
  already_redeemed: "already_used",
  nothing_to_reset: "nothing_to_reset",
  no_credit: "not_available",
};

const claudeOutcomes: Record<ClaudeResetClaimResult["result"], ResetOutcome> = {
  reset: "used",
  already_used: "already_used",
  not_limited: "nothing_to_reset",
  cooldown: "cooldown",
  ineligible: "not_available",
  unavailable: "unconfirmed",
};

// Uses one saved reset on an account. `result` is the provider's own answer;
// null when the account is gone or can't be signed in.
export const spendSavedReset = async (
  database: Database,
  providerAccountId: string,
  resetId: string,
  { automatic = false } = {}
) => {
  const stored = await findProviderAccountById(database, providerAccountId);
  const account =
    stored && isTrackingAccount(stored)
      ? await resolveAccount(database, stored)
      : null;
  if (!account) return null;
  if (account.provider === "codex") {
    const result = await redeemCodexResetCredit(
      database,
      account,
      resetId,
      automatic
    );
    return {
      outcome: codexOutcomes[result.code] ?? "unconfirmed",
      resetsLeft: describeCodexResets(account)?.saved ?? null,
      result,
    };
  }
  const result = await claimClaudeReset(database, account, resetId, automatic);
  return {
    outcome: isConfirmed(result)
      ? claudeOutcomes[result.result]
      : ("unconfirmed" as const),
    resetsLeft: result.resetsLeft,
    result,
  };
};
