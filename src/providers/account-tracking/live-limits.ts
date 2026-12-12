import { requiresClaudeExtraUsage } from "../claude-extra-usage";
import type { ClaudeSubscriptionUsage } from "./claude";
import type { CodexRateLimitWindow, CodexUsageStatus } from "./codex";
import { readBoolean, readNumber, readObject, readString } from "./decode";
import { claudeWindowScope } from "./limit-scope";

// Proxied responses carry the account's limits as they stand after the
// request. Claude Code reads Anthropic's unified rate-limit headers; codex-rs
// (codex-api/src/rate_limits.rs) reads Codex's headers and websocket events.
// A reading holds only what the response reported, and merging it keeps every
// other field at its value from the last usage-endpoint poll.

type ClaudeWindow = NonNullable<ClaudeSubscriptionUsage["fiveHour"]>;
type ClaudeWindowReading = Partial<
  Pick<ClaudeWindow, "utilization" | "resetsAt">
>;

export type ClaudeLiveLimits = {
  provider: "claude";
  // Keyed like the usage endpoint: five_hour, seven_day, seven_day_*.
  windows: Record<string, ClaudeWindowReading>;
};

type CodexWindowReading = {
  usedPercent: number;
  windowSeconds: number | null;
  resetAt: number | null;
};

export type CodexLiveLimits = {
  provider: "codex";
  primaryWindow: CodexWindowReading | null;
  secondaryWindow: CodexWindowReading | null;
  credits: CodexUsageStatus["credits"];
  planType: string | null;
};

export type LiveLimits = ClaudeLiveLimits | CodexLiveLimits;

// Claude Code's header names for the usage endpoint's windows.
export const CLAUDE_WINDOW_HEADERS = {
  five_hour: "5h",
  seven_day: "7d",
  seven_day_overage_included: "7d_oi",
} as const;

const isClaudeWindowKey = (value: string): boolean =>
  value === "five_hour" || value.startsWith("seven_day");

const readHeaderNumber = (value: string | null): number | undefined => {
  if (!value?.trim()) {
    return undefined;
  }
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
};

const readHeaderBoolean = (value: string | null): boolean | null => {
  const flag = value?.trim().toLowerCase();
  if (flag === "true" || flag === "1") return true;
  if (flag === "false" || flag === "0") return false;
  return null;
};

export const readClaudeLiveLimits = (
  headers: Headers,
  rateLimitError?: unknown,
  claimMode: "ignore" | "scoped" | "infer" = "infer"
): ClaudeLiveLimits | null => {
  const header = (name: string) =>
    headers.get(`anthropic-ratelimit-unified-${name}`);
  const resetAt = (name: string) => {
    const seconds = readHeaderNumber(header(name));
    return seconds === undefined ? null : new Date(seconds * 1000).toJSON();
  };
  const windows: ClaudeLiveLimits["windows"] = {};
  for (const [key, name] of Object.entries(CLAUDE_WINDOW_HEADERS)) {
    // Keep sub-100% readings below the exhaustion threshold.
    const fraction = readHeaderNumber(header(`${name}-utilization`));
    const resetsAt = resetAt(`${name}-reset`);
    if (fraction === undefined && !resetsAt) continue;
    const window: ClaudeWindowReading = {};
    if (fraction !== undefined) window.utilization = fraction * 100;
    if (resetsAt) window.resetsAt = resetsAt;
    windows[key] = window;
  }
  // A paid-feature refusal can carry a rejected claim even with quota left.
  const claim = header("representative-claim")?.trim() ?? "";
  if (
    claimMode !== "ignore" &&
    header("status") === "rejected" &&
    isClaudeWindowKey(claim) &&
    !requiresClaudeExtraUsage(headers, rateLimitError)
  ) {
    const window = windows[claim] ?? {};
    // The unified hint can repeat an unrelated window's reset.
    const unified = !window.resetsAt && resetAt("reset");
    if (
      unified &&
      !Object.values(windows).some((other) => other.resetsAt === unified)
    ) {
      window.resetsAt = unified;
    }
    // An unconfirmed 429 can still identify a rejected meter. Only fill a
    // missing reading when both the scope and its reset are unambiguous.
    if (claimMode === "infer") {
      window.utilization = Math.max(window.utilization ?? 0, 100);
      windows[claim] = window;
    } else if (window.resetsAt && claudeWindowScope(claim).kind !== "unknown") {
      window.utilization ??= 100;
      windows[claim] = window;
    }
  }
  return Object.keys(windows).length ? { provider: "claude", windows } : null;
};

// Like codex-rs, a window without a used percent, or all zeros, carries no data.
const codexWindow = (
  usedPercent: number | null | undefined,
  windowMinutes: number | null | undefined,
  resetAt: number | null | undefined
): CodexWindowReading | null => {
  if (
    usedPercent === null ||
    usedPercent === undefined ||
    usedPercent < 0 ||
    (usedPercent === 0 && !windowMinutes && !resetAt)
  ) {
    return null;
  }
  return {
    usedPercent,
    windowSeconds: windowMinutes ? windowMinutes * 60 : null,
    resetAt: resetAt || null,
  };
};

const codexCredits = (
  hasCredits: boolean | null,
  unlimited: boolean | null,
  balance: string | null | undefined
): CodexUsageStatus["credits"] =>
  hasCredits === null || unlimited === null
    ? null
    : { hasCredits, unlimited, balance: balance?.trim() || null };

const codexLiveLimits = (
  fields: Omit<CodexLiveLimits, "provider">
): CodexLiveLimits | null =>
  Object.values(fields).some((value) => value !== null)
    ? { provider: "codex", ...fields }
    : null;

export const readCodexLiveLimits = (
  headers: Headers
): CodexLiveLimits | null => {
  const window = (name: "primary" | "secondary") =>
    codexWindow(
      readHeaderNumber(headers.get(`x-codex-${name}-used-percent`)),
      readHeaderNumber(headers.get(`x-codex-${name}-window-minutes`)),
      readHeaderNumber(headers.get(`x-codex-${name}-reset-at`))
    );
  return codexLiveLimits({
    primaryWindow: window("primary"),
    secondaryWindow: window("secondary"),
    credits: codexCredits(
      readHeaderBoolean(headers.get("x-codex-credits-has-credits")),
      readHeaderBoolean(headers.get("x-codex-credits-unlimited")),
      headers.get("x-codex-credits-balance")
    ),
    planType: null,
  });
};

// The websocket transport sends `codex.rate_limits` events instead of
// headers; they also carry the plan. Events for a metered feature's own limit
// are not the account's main windows.
export const readCodexLiveLimitsEvent = (
  payload: Record<string, unknown>
): CodexLiveLimits | null => {
  const limitName =
    readString(payload.metered_limit_name) ?? readString(payload.limit_name);
  const rateLimits =
    limitName && limitName.toLowerCase() !== "codex"
      ? null
      : readObject(payload.rate_limits);
  const window = (name: "primary" | "secondary") => {
    const input = readObject(rateLimits?.[name]);
    return codexWindow(
      readNumber(input?.used_percent),
      readNumber(input?.window_minutes),
      readNumber(input?.reset_at)
    );
  };
  const credits = readObject(payload.credits);
  return codexLiveLimits({
    primaryWindow: window("primary"),
    secondaryWindow: window("secondary"),
    credits: codexCredits(
      readBoolean(credits?.has_credits),
      readBoolean(credits?.unlimited),
      readString(credits?.balance)
    ),
    planType: readString(payload.plan_type),
  });
};

const mergeClaudeWindow = (
  previous: ClaudeSubscriptionUsage["fiveHour"] | undefined,
  reading: ClaudeWindowReading | undefined
): ClaudeSubscriptionUsage["fiveHour"] =>
  reading
    ? {
        utilization: null,
        resetsAt: null,
        limitDollars: null,
        usedDollars: null,
        remainingDollars: null,
        ...previous,
        ...(reading.resetsAt && reading.resetsAt !== previous?.resetsAt
          ? { utilization: null }
          : {}),
        ...reading,
      }
    : (previous ?? null);

export const mergeClaudeLiveLimits = (
  previous: ClaudeSubscriptionUsage | undefined,
  { windows }: ClaudeLiveLimits
): ClaudeSubscriptionUsage => {
  const { five_hour, seven_day, ...modelWindows } = windows;
  const merged: ClaudeSubscriptionUsage = {
    source: "oauth",
    modelWindows: {},
    extraUsage: null,
    limits: [],
    ...previous,
    fiveHour: mergeClaudeWindow(previous?.fiveHour, five_hour),
    sevenDay: mergeClaudeWindow(previous?.sevenDay, seven_day),
  };
  for (const [key, reading] of Object.entries(modelWindows)) {
    merged.modelWindows = {
      ...merged.modelWindows,
      [key]: mergeClaudeWindow(merged.modelWindows[key], reading),
    };
  }
  return merged;
};

const mergeCodexWindow = (
  previous: CodexRateLimitWindow | null | undefined,
  reading: CodexWindowReading | null,
  nowSeconds: number
): CodexRateLimitWindow | null => {
  if (!reading) {
    return previous ?? null;
  }
  const resetAt = reading.resetAt ?? previous?.resetAt ?? null;
  return {
    usedPercent: reading.usedPercent,
    windowSeconds: reading.windowSeconds ?? previous?.windowSeconds ?? null,
    resetAt,
    resetAfterSeconds:
      resetAt === null ? null : Math.max(0, resetAt - nowSeconds),
  };
};

export const mergeCodexLiveLimits = (
  previous: CodexUsageStatus | undefined,
  limits: CodexLiveLimits,
  now: number
): CodexUsageStatus => {
  const nowSeconds = Math.floor(now / 1000);
  return {
    allowed: null,
    limitReached: null,
    spendControl: null,
    additionalRateLimits: [],
    rateLimitReachedType: null,
    resetCreditsAvailable: null,
    ...previous,
    planType: limits.planType ?? previous?.planType ?? null,
    primaryWindow: mergeCodexWindow(
      previous?.primaryWindow,
      limits.primaryWindow,
      nowSeconds
    ),
    secondaryWindow: mergeCodexWindow(
      previous?.secondaryWindow,
      limits.secondaryWindow,
      nowSeconds
    ),
    credits: limits.credits ?? previous?.credits ?? null,
  };
};

type LimitWindow = {
  usedPercent?: number | null;
  utilization?: number | null;
  resetAt?: number | null;
  resetsAt?: string | null;
  resetAfterSeconds?: number | null;
  windowSeconds?: number | null;
};

const windowReset = (
  window: LimitWindow | null | undefined,
  observedAt?: number
): number | null => {
  const reset =
    window?.resetAt !== null && window?.resetAt !== undefined
      ? window.resetAt * 1000
      : Date.parse(window?.resetsAt ?? "");
  if (Number.isFinite(reset)) return reset;
  const relative = window?.resetAfterSeconds;
  return observedAt !== undefined &&
    typeof relative === "number" &&
    Number.isFinite(relative) &&
    relative >= 0
    ? observedAt + relative * 1000
    : null;
};

export const normalizeCodexPollResets = (
  status: CodexUsageStatus,
  observedAt: number
): CodexUsageStatus => {
  const normalize = (window: CodexRateLimitWindow | null | undefined) => {
    if (!window) return null;
    const reset = windowReset(window, observedAt);
    return { ...window, resetAt: reset === null ? null : reset / 1000 };
  };
  return {
    ...status,
    primaryWindow: normalize(status.primaryWindow),
    secondaryWindow: normalize(status.secondaryWindow),
    additionalRateLimits: status.additionalRateLimits.map((limit) => ({
      ...limit,
      primaryWindow: normalize(limit.primaryWindow),
      secondaryWindow: normalize(limit.secondaryWindow),
    })),
  };
};

// Allow two minutes of reset jitter, capped at 1% of either known window so
// short windows remain distinguishable. A matched window keeps the poll reset.
const windowForPoll = (
  polled: LimitWindow | null | undefined,
  traffic: LimitWindow | null | undefined,
  now: number
): number | null => {
  const trafficReset = windowReset(traffic);
  if (!traffic || trafficReset === null || trafficReset <= now) return null;
  const pollReset = windowReset(polled);
  if (pollReset === null) return trafficReset;
  const tolerance = Math.min(
    120_000,
    ...[polled?.windowSeconds, traffic.windowSeconds]
      .filter(
        (seconds): seconds is number =>
          typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
      )
      .map((seconds) => seconds * 1000 * 0.01)
  );
  const difference = trafficReset - pollReset;
  if (difference > tolerance) return trafficReset;
  if (difference < -tolerance || pollReset <= now) return null;
  const pollPercent = polled?.usedPercent ?? polled?.utilization ?? 0;
  const trafficPercent = traffic.usedPercent ?? traffic.utilization;
  return trafficPercent !== undefined &&
    trafficPercent !== null &&
    trafficPercent >= pollPercent
    ? pollReset
    : null;
};

export const selectLiveLimitsForPoll = (
  polled:
    | { provider: "claude"; subscription?: ClaudeSubscriptionUsage }
    | { provider: "codex"; status?: CodexUsageStatus },
  traffic: LiveLimits,
  now: number
): LiveLimits | null => {
  if (polled.provider === "claude" && traffic.provider === "claude") {
    const usage = polled.subscription;
    const windows: ClaudeLiveLimits["windows"] = {};
    for (const [key, reading] of Object.entries(traffic.windows)) {
      const previous =
        key === "five_hour"
          ? usage?.fiveHour
          : key === "seven_day"
            ? usage?.sevenDay
            : usage?.modelWindows?.[key];
      const reset = windowForPoll(previous, reading, now);
      if (reset !== null)
        windows[key] = { ...reading, resetsAt: new Date(reset).toISOString() };
    }
    return Object.keys(windows).length ? { provider: "claude", windows } : null;
  }
  if (polled.provider === "codex" && traffic.provider === "codex") {
    const select = (
      previous: CodexRateLimitWindow | null | undefined,
      reading: CodexWindowReading | null
    ) => {
      const reset = windowForPoll(previous, reading, now);
      return reset !== null && reading
        ? { ...reading, resetAt: reset / 1000 }
        : null;
    };
    return codexLiveLimits({
      credits: traffic.credits,
      planType: traffic.planType,
      primaryWindow: select(
        polled.status?.primaryWindow,
        traffic.primaryWindow
      ),
      secondaryWindow: select(
        polled.status?.secondaryWindow,
        traffic.secondaryWindow
      ),
    });
  }
  return null;
};
