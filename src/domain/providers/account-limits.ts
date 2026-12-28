import type { ProviderAccountRecord } from "../../db/repositories/provider-accounts";
import type { WeeklyWindow } from "../../db/schema";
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

const quotaWindows = (data: AccountQuota["data"] | undefined) => {
  const windows: [string, RawWindow | undefined, LimitScope, string?][] = [];
  if (data?.provider === "codex") {
    const status = data.status;
    const add = (
      window: RawWindow | undefined,
      fallback: string,
      name?: string
    ) => {
      const span = spanLabel(window?.windowSeconds, fallback);
      const weekly = window?.windowSeconds
        ? window.windowSeconds === 604_800
        : fallback === "7d";
      windows.push([
        name ? `${name} ${span}` : span,
        window,
        name ? UNKNOWN : ALL,
        weekly ? (name ?? "All models") : "",
      ]);
    };
    add(status?.primaryWindow, "5h");
    add(status?.secondaryWindow, "7d");
    for (const limit of status?.additionalRateLimits ?? []) {
      const name = limit.limitName ?? limit.meteredFeature ?? "Extra";
      add(limit.primaryWindow, "5h", name);
      add(limit.secondaryWindow, "7d", name);
    }
  } else if (data?.provider === "claude") {
    const usage = data.subscription;
    windows.push(
      ["5h", usage?.fiveHour, ALL],
      ["7d", usage?.sevenDay, ALL, "All models"]
    );
    for (const [key, window] of Object.entries(usage?.modelWindows ?? {})) {
      windows.push([
        claudeWindowLabel(key),
        window,
        claudeWindowScope(key),
        key.replace(/^seven_day_/u, "").replaceAll("_", " "),
      ]);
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
          limit.modelDisplayName ??
            limit.modelId?.replace(/^claude-/u, "") ??
            limit.surface ??
            "Scoped",
        ]);
      }
    }
  }
  return windows;
};

// Use the same family for a scoped limit whether Claude names it by ID,
// display name or seven_day_* key.
const weeklyFamily = (scope: LimitScope, fallback: string) => {
  const model = scope.kind === "model" && scope.models[0];
  if (!model) return fallback;
  return model
    .replace(/^claude-/u, "")
    .replace(
      /^([a-z]+)-(\d+(?:-\d+)*)$/u,
      (_, family: string, version: string) =>
        `${family} ${version.replaceAll("-", ".")}`
    );
};

export const weeklyWindows = (
  data: AccountQuota["data"],
  fetchedAt: number
): WeeklyWindow[] => {
  const families = new Map<string, WeeklyWindow>();
  for (const [label, raw, scope, family] of quotaWindows(data)) {
    if (!family) continue;
    const window = toWindow(label, raw, scope, fetchedAt);
    if (!window) continue;
    const name = weeklyFamily(scope, family);
    // Claude can describe the same pool in both seven_day_* and weekly_scoped.
    const key = name.toLowerCase();
    const previous = families.get(key);
    const reset = window.resetsAt;
    const used = reset !== null && reset <= fetchedAt ? 0 : window.usedPercent;
    if (
      !previous ||
      previous.used < used ||
      (previous.used === used && previous.reset === null)
    ) {
      families.set(key, {
        family: name.charAt(0).toUpperCase() + name.slice(1),
        used,
        reset:
          reset ??
          (previous?.reset && previous.reset > fetchedAt
            ? previous.reset
            : null),
      });
    }
  }
  return [...families.values()];
};

// Reading cached limits never contacts a provider.
export const describeAccountLimits = (
  account: ProviderAccountRecord
): AccountLimits => {
  const tracked = isTrackingAccount(account) ? account : null;
  const quota = tracked ? getCachedProviderAccountQuota(tracked) : null;
  const fetchedAt = quota?.fetchedAt ?? null;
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
    fetchedAt,
    windows: quotaWindows(data)
      .map(([label, window, scope]) =>
        toWindow(label, window, scope, fetchedAt)
      )
      .filter((window): window is LimitWindow => window !== null),
    savedResets,
  };
};
