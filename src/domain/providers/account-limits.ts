import type { ProviderAccountRecord } from "../../db/repositories/provider-accounts";
import { toMillisecondsTimestamp } from "../../utils/timestamp";
import {
  type AccountQuota,
  getCachedProviderAccountQuota,
  isTrackingAccount,
  peekCodexResetCredits,
} from "./provider-account-tracking";
import { describeClaudeResets } from "./reset-spends";

// The requests a window limits. A model window covers each model ID in
// `models` and every ID that extends it with "-", such as dated snapshots, so
// "claude-opus" covers "claude-opus-5-5". "unknown" is a window Kleis cannot
// tie to models, such as a surface or a Codex feature limit.
type LimitScope =
  | { kind: "all" }
  | { kind: "model"; models: string[] }
  | { kind: "unknown" };

type LimitWindow = {
  label: string;
  usedPercent: number;
  resetsAt: number | null;
  scope: LimitScope;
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

type RawWindow = {
  usedPercent?: number | null;
  utilization?: number | null;
  windowSeconds?: number | null;
  resetAt?: number | null;
  resetAfterSeconds?: number | null;
  resetsAt?: string | null;
} | null;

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

// Claude Code 2.1.337 names seven_day_overage_included (its 7d_oi header) the
// "Fable limit".
const CLAUDE_MODEL_WINDOWS: Partial<Record<string, string>> = {
  seven_day_opus: "claude-opus",
  seven_day_sonnet: "claude-sonnet",
  seven_day_overage_included: "claude-fable",
};

const claudeWindowScope = (key: string): LimitScope => {
  const model = CLAUDE_MODEL_WINDOWS[key];
  return model ? { kind: "model", models: [model] } : UNKNOWN;
};

// A scoped row names its model by display name, a family ("Fable") or a model
// ("Fable 5.1"), the way Claude's model IDs spell them: claude-fable-5-1.
const claudeLimitScope = (
  displayName: string | null,
  modelId: string | null
): LimitScope => {
  if (displayName && /^[a-z]+(?: \d+(?:\.\d+)*)?$/iu.test(displayName)) {
    const id = displayName.toLowerCase().replaceAll(/[ .]/gu, "-");
    return { kind: "model", models: [`claude-${id}`] };
  }
  if (modelId && /^claude-[a-z0-9-]+$/u.test(modelId)) {
    return { kind: "model", models: [modelId] };
  }
  return UNKNOWN;
};

// The admin draws the provider's own windows, so each limit on some models
// carries its scope. One without a scope is unknown.
export const withLimitScopes = (quota: AccountQuota | null) => {
  const data = quota?.data;
  if (data?.provider !== "claude" || !data.subscription) return quota;
  const { modelWindows, limits } = data.subscription;
  return {
    ...quota,
    data: {
      ...data,
      subscription: {
        ...data.subscription,
        modelWindows: Object.fromEntries(
          Object.entries(modelWindows ?? {}).map(([key, window]) => [
            key,
            window && { ...window, scope: claudeWindowScope(key) },
          ])
        ),
        limits: (limits ?? []).map((limit) => ({
          ...limit,
          scope: claudeLimitScope(limit.modelDisplayName, limit.modelId),
        })),
      },
    },
  };
};

const toWindow = (
  label: string,
  window: RawWindow | undefined,
  scope: LimitScope,
  fetchedAt: number | null
): LimitWindow | null => {
  const percent = window?.usedPercent ?? window?.utilization;
  if (typeof percent !== "number" || !Number.isFinite(percent)) return null;
  let resetsAt: number | null = null;
  if (typeof window?.resetAt === "number") {
    resetsAt = toMillisecondsTimestamp(window.resetAt);
  } else if (window?.resetsAt) {
    const parsed = Date.parse(window.resetsAt);
    resetsAt = Number.isFinite(parsed) ? parsed : null;
  } else if (
    fetchedAt !== null &&
    typeof window?.resetAfterSeconds === "number"
  ) {
    resetsAt = fetchedAt + window.resetAfterSeconds * 1000;
  }
  return {
    label,
    usedPercent: Math.max(0, Math.min(100, percent)),
    resetsAt,
    scope,
  };
};

// Limits from the cached snapshot only; reading them never contacts a
// provider. Shared by every endpoint that shows limits outside the admin.
export const describeAccountLimits = (
  account: ProviderAccountRecord
): AccountLimits => {
  const tracked = isTrackingAccount(account) ? account : null;
  const quota = tracked ? getCachedProviderAccountQuota(tracked) : null;
  const fetchedAt = quota?.fetchedAt ?? null;
  const data = quota?.data;
  const windows: [string, RawWindow | undefined, LimitScope][] = [];
  let savedResets: number | null = null;
  if (data?.provider === "codex") {
    const status = data.status;
    windows.push(
      [
        spanLabel(status?.primaryWindow?.windowSeconds, "5h"),
        status?.primaryWindow,
        ALL,
      ],
      [
        spanLabel(status?.secondaryWindow?.windowSeconds, "7d"),
        status?.secondaryWindow,
        ALL,
      ]
    );
    for (const limit of status?.additionalRateLimits ?? []) {
      const name = limit.limitName ?? limit.meteredFeature ?? "Extra";
      windows.push(
        [
          `${name} ${spanLabel(limit.primaryWindow?.windowSeconds, "5h")}`,
          limit.primaryWindow,
          UNKNOWN,
        ],
        [
          `${name} ${spanLabel(limit.secondaryWindow?.windowSeconds, "7d")}`,
          limit.secondaryWindow,
          UNKNOWN,
        ]
      );
    }
    savedResets =
      (tracked ? peekCodexResetCredits(tracked)?.availableCount : null) ??
      status?.resetCreditsAvailable ??
      null;
  } else if (data?.provider === "claude") {
    const usage = data.subscription;
    windows.push(["5h", usage?.fiveHour, ALL], ["7d", usage?.sevenDay, ALL]);
    for (const [key, window] of Object.entries(usage?.modelWindows ?? {})) {
      windows.push([claudeWindowLabel(key), window, claudeWindowScope(key)]);
    }
    for (const limit of usage?.limits ?? []) {
      if (limit.kind === "weekly_scoped") {
        windows.push([
          `${limit.modelDisplayName ?? limit.modelId ?? "Scoped"} 7d`,
          {
            utilization: limit.percent ?? null,
            resetsAt: limit.resetsAt ?? null,
          },
          claudeLimitScope(limit.modelDisplayName, limit.modelId),
        ]);
      }
    }
    const resets = describeClaudeResets(account);
    savedResets =
      resets && resets.unavailable !== "checking" ? resets.saved : null;
  }
  return {
    id: account.id,
    provider: account.provider,
    label: account.label,
    enabled: account.enabled,
    fetchedAt,
    windows: windows
      .map(([label, window, scope]) =>
        toWindow(label, window, scope, fetchedAt)
      )
      .filter((window): window is LimitWindow => window !== null),
    savedResets,
  };
};
