import type { ProviderAccountRecord } from "../../db/repositories/provider-accounts";
import { readNumber } from "../../providers/account-tracking/decode";
import {
  claudeWindowScope,
  type LimitScope,
} from "../../providers/account-tracking/limit-scope";
import { toMillisecondsTimestamp } from "../../utils/timestamp";
import {
  type AccountQuota,
  getCachedProviderAccountQuota,
  isTrackingAccount,
  meterObservedAt,
  peekCodexResetCredits,
} from "./provider-account-tracking";
import { describeClaudeResets } from "./reset-spends";

type LimitWindow = {
  label: string;
  usedPercent: number;
  resetsAt: number | null;
  scope: LimitScope;
};

type QuotaWindow = Omit<LimitWindow, "usedPercent"> & {
  usedPercent: number | null;
  spanSeconds: number | null;
};

export type AccountLimits = {
  id: string;
  provider: ProviderAccountRecord["provider"];
  label: string | null;
  enabled: boolean;
  fetchedAt: number | null;
  windows: LimitWindow[];
  savedResets: number | null;
};

export const WEEK_SECONDS = 7 * 24 * 3600;

const spanLabel = (seconds: number | null | undefined, fallback: string) => {
  if (typeof seconds !== "number" || seconds <= 0) return fallback;
  const hours = Math.round(seconds / 3600);
  return hours >= 24 && hours % 24 === 0 ? `${hours / 24}d` : `${hours}h`;
};

const claudeWindowLabel = (key: string): string =>
  key === "seven_day_overage_included"
    ? "7d incl. extra"
    : `${key.replace(/^seven_day_/u, "").replaceAll("_", " ")} 7d`;

const ALL: LimitScope = { kind: "all" };
const UNKNOWN: LimitScope = { kind: "unknown" };

// A scoped row names its model by display name, a family ("Fable") or a model
// ("Fable 5.1"), the way Claude's model IDs spell them: claude-fable-5-1.
const claudeLimitScope = (
  displayName: string | null,
  modelId: string | null
): LimitScope => {
  if (modelId && /^claude-[a-z0-9-]+$/u.test(modelId)) {
    return { kind: "model", models: [modelId] };
  }
  if (displayName && /^[a-z]+(?: \d+(?:\.\d+)*)?$/iu.test(displayName)) {
    const id = displayName.toLowerCase().replaceAll(/[ .]/gu, "-");
    return { kind: "model", models: [`claude-${id}`] };
  }
  return UNKNOWN;
};

// A missing window doesn't apply. A window without a reading still matters
// for placement, even though there's no percentage to show in /api/limits.
export const quotaWindows = (
  quota: AccountQuota | null,
  observedAfter?: number
): QuotaWindow[] | null => {
  if (!quota) return null;
  const { data } = quota;
  const windows: QuotaWindow[] = [];
  const add = (
    label: string,
    scope: LimitScope,
    spanSeconds: number | null,
    used: number | null | undefined,
    resetsAt: number | null
  ) => {
    const percent = readNumber(used);
    windows.push({
      label,
      scope,
      spanSeconds: spanSeconds && spanSeconds > 0 ? spanSeconds : null,
      usedPercent:
        percent === null ? null : Math.max(0, Math.min(100, percent)),
      resetsAt: readNumber(resetsAt),
    });
  };
  if (data.provider === "codex") {
    const { status } = data;
    if (!status) return null;
    const observedAt = data.statusObservedAt ?? quota.fetchedAt;
    const pair = (
      family: Partial<typeof status>,
      scope: LimitScope,
      prefix = ""
    ) => {
      for (const [window, fallback] of [
        [family.primaryWindow, "5h"],
        [family.secondaryWindow, "7d"],
      ] as const) {
        if (!window) continue;
        const { windowSeconds, resetAt, resetAfterSeconds } = window;
        const label = `${prefix}${spanLabel(windowSeconds, fallback)}`;
        const reset =
          typeof resetAt === "number"
            ? toMillisecondsTimestamp(resetAt)
            : observedAt !== null && typeof resetAfterSeconds === "number"
              ? observedAt + resetAfterSeconds * 1000
              : null;
        add(label, scope, windowSeconds, window.usedPercent, reset);
      }
    };
    pair(status, ALL);
    for (const limit of status.additionalRateLimits ?? []) {
      const name = limit.limitName ?? limit.meteredFeature ?? "Extra";
      pair(limit, UNKNOWN, `${name} `);
    }
  } else {
    const usage = data.subscription;
    if (!usage) return null;
    const { fiveHour, sevenDay, modelWindows, limits } = usage;
    const meter = (
      label: string,
      window: typeof fiveHour | (typeof limits)[number],
      scope: LimitScope = ALL,
      span = WEEK_SECONDS
    ) => {
      if (!window) return;
      const used =
        "utilization" in window ? window.utilization : window.percent;
      const reset = Date.parse(window.resetsAt ?? "");
      const stale =
        observedAfter !== undefined &&
        !Number.isFinite(reset) &&
        (used ?? 0) >= 100 &&
        (meterObservedAt(window) ?? quota.fetchedAt ?? 0) <= observedAfter;
      add(label, scope, span, stale ? null : used, reset);
    };
    meter("5h", fiveHour, ALL, 5 * 3600);
    meter("7d", sevenDay);
    for (const [key, window] of Object.entries(modelWindows ?? {})) {
      meter(claudeWindowLabel(key), window, claudeWindowScope(key));
    }
    for (const limit of limits ?? []) {
      if (limit.kind !== "weekly_scoped") continue;
      const { modelId, modelDisplayName } = limit;
      meter(
        `${modelDisplayName ?? modelId ?? "Scoped"} 7d`,
        limit,
        claudeLimitScope(modelDisplayName, modelId)
      );
    }
  }
  return windows;
};

// Limits from the cached snapshot only; reading them never contacts a
// provider. Shared by every endpoint that shows limits outside the admin.
export const describeAccountLimits = (
  account: ProviderAccountRecord
): AccountLimits => {
  const tracked = isTrackingAccount(account) ? account : null;
  const quota = tracked ? getCachedProviderAccountQuota(tracked) : null;
  const data = quota?.data;
  let savedResets: number | null = null;
  if (data?.provider === "codex") {
    savedResets =
      (tracked ? peekCodexResetCredits(tracked)?.availableCount : null) ??
      data.status?.resetCreditsAvailable ??
      null;
  } else if (data?.provider === "claude") {
    const resets = describeClaudeResets(account);
    savedResets =
      resets && resets.unavailable !== "checking" ? resets.saved : null;
  }
  return {
    id: account.id,
    provider: account.provider,
    label: account.label,
    enabled: account.enabled,
    fetchedAt: quota?.fetchedAt ?? null,
    windows: (quotaWindows(quota) ?? []).flatMap(
      ({ label, usedPercent, resetsAt, scope }) =>
        usedPercent === null ? [] : [{ label, usedPercent, resetsAt, scope }]
    ),
    savedResets,
  };
};
