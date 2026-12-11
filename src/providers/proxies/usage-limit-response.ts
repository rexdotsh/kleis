import type { Provider } from "../../db/schema";
import { isObjectRecord } from "../../utils/object";
import {
  claudeWindowScope,
  limitAppliesToModel,
} from "../account-tracking/limit-scope";
import {
  CLAUDE_WINDOW_HEADERS,
  type LiveLimits,
} from "../account-tracking/live-limits";
import { requiresClaudeExtraUsage } from "../claude-extra-usage";
import {
  createProxyResponseHeaders,
  passthroughProxyResponse,
} from "./response";
import { readUpstreamErrorFields } from "./upstream-error";

export type LimitResponseMode = "wait" | "fail";

const nonnegativeNumber = (value: unknown): number | null => {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
};

const timestamp = (value: number | null): number | null =>
  value !== null && Number.isFinite(new Date(value).getTime()) ? value : null;

const futureTimestamp = (value: number | null, now: number): number | null => {
  const reset = timestamp(value);
  return reset !== null && reset > now ? reset : null;
};

const latestReset = (resets: (number | null)[]): number | null => {
  const valid = resets.filter((reset): reset is number => reset !== null);
  return valid.length ? Math.max(...valid) : null;
};

const retryReset = (headers: Headers, now: number): number | null => {
  const retryAfter = headers.get("retry-after");
  const seconds = nonnegativeNumber(retryAfter);
  const milliseconds = nonnegativeNumber(headers.get("retry-after-ms"));
  return latestReset([
    timestamp(
      seconds === null ? Date.parse(retryAfter ?? "") : now + seconds * 1000
    ),
    timestamp(milliseconds === null ? null : now + milliseconds),
  ]);
};

const claudeLimitHints = (headers: Headers, now: number) => {
  const header = (name: string) =>
    headers.get(`anthropic-ratelimit-unified-${name}`);
  const seconds = nonnegativeNumber(header("reset"));
  return {
    rejected: header("status") === "rejected",
    claim: header("representative-claim")?.trim() ?? "",
    unifiedReset: futureTimestamp(
      seconds === null ? null : seconds * 1000,
      now
    ),
  };
};

const exhaustedResets = (
  limits: LiveLimits | null,
  headers: Headers,
  provider: Provider,
  model: string,
  now: number
): number[] => {
  if (provider === "claude") {
    const hints = claudeLimitHints(headers, now);
    const { rejected, claim } = hints;
    const applies = (key: string) =>
      limitAppliesToModel(claudeWindowScope(key), model);
    const windows = limits?.provider === "claude" ? limits.windows : {};
    let unifiedReset = hints.unifiedReset;
    const resets: number[] = [];
    let claimFull = false;
    for (const [key, name] of Object.entries(CLAUDE_WINDOW_HEADERS)) {
      // Cached percentages round near-full fractions up to 100%.
      const fraction = headers.get(
        `anthropic-ratelimit-unified-${name}-utilization`
      );
      const full = (nonnegativeNumber(fraction) ?? 0) >= 1;
      if (key === claim) {
        claimFull = full;
        continue;
      }
      const at = futureTimestamp(Date.parse(windows[key]?.resetsAt ?? ""), now);
      if (at === null) continue;
      if (full && applies(key)) resets.push(at);
      else if (at === unifiedReset) {
        // A unified hint can repeat a window that doesn't block this model.
        unifiedReset = null;
      }
    }
    // A rejected claim is itself evidence of exhaustion, even without a reading.
    const claimBlocks = (rejected || claimFull) && applies(claim);
    const claimedAt = windows[claim]?.resetsAt;
    const claimedReset = claimBlocks
      ? futureTimestamp(claimedAt ? Date.parse(claimedAt) : unifiedReset, now)
      : null;
    if (!rejected && claimedReset === null) return [];
    if (claimedReset !== null) resets.push(claimedReset);
    if (!claim && !resets.length && unifiedReset !== null)
      resets.push(unifiedReset);
    return resets;
  }
  if (provider !== "codex") return [];
  const activeLimit =
    headers
      .get("x-codex-active-limit")
      ?.trim()
      .toLowerCase()
      .replaceAll("_", "-") || "codex";
  const named =
    activeLimit === "codex" || activeLimit.startsWith("codex-")
      ? activeLimit
      : `codex-${activeLimit}`;
  const windowFamily = (name: string) =>
    /^x-(.+)-(?:primary|secondary)-used-percent$/.exec(name)?.[1];
  // Limits without their own headers (e.g. premium) report on the default
  // x-codex-primary/secondary windows.
  const family = [...headers.keys()].some(
    (name) => windowFamily(name) === named
  )
    ? named
    : "codex";
  const resets: number[] = [];
  for (const [name, value] of headers) {
    if (windowFamily(name) !== family) continue;
    const prefix = name.slice(0, -"-used-percent".length);
    const used = nonnegativeNumber(value);
    if (used === null || used < 100) continue;
    const absolute = nonnegativeNumber(headers.get(`${prefix}-reset-at`));
    const relative = nonnegativeNumber(
      headers.get(`${prefix}-reset-after-seconds`)
    );
    const reset = futureTimestamp(
      timestamp(absolute === null ? null : absolute * 1000) ??
        timestamp(relative === null ? null : now + relative * 1000),
      now
    );
    if (reset !== null) resets.push(reset);
  }
  return resets;
};

const clearRetryHeaders = (headers: Headers): void => {
  const retryHeaders = [...headers.keys()].filter((name) =>
    name.includes("retry")
  );
  for (const name of retryHeaders) headers.delete(name);
};

const formatResetTime = (reset: number, now: number): string => {
  const iso = new Date(reset).toISOString();
  const time = `${iso.slice(11, 16)} UTC`;
  if (iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10))
    return time;
  const date = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(reset);
  return `${date} ${time}`;
};

export const createUsageLimitResponse = (input: {
  provider: Provider;
  accountLabel: string | null;
  resetsAt: number | null;
  now: number;
  headers?: HeadersInit;
  errorType?: string | null;
  errorCode?: string | null;
  mode?: LimitResponseMode;
}): Response => {
  const provider = input.provider === "claude" ? "Claude" : "Codex";
  const account = input.accountLabel;
  const reset = futureTimestamp(input.resetsAt, input.now);
  const resetsAt = reset === null ? null : new Date(reset).toISOString();
  const minutes = Math.max(
    1,
    Math.ceil(((reset ?? input.now) - input.now) / 60_000)
  );
  const duration =
    minutes >= 60
      ? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
      : `${minutes}m`;
  const fail = input.mode === "fail";
  const resetMessage = resetsAt
    ? `Resets at ${resetsAt} (in ${duration}).`
    : "Reset time unknown.";
  const limit = `${provider} limit${account === null ? "" : ` for ${JSON.stringify(account)}`}`;
  const message = fail
    ? `${provider} usage limit reached${account === null ? "" : ` for account ${JSON.stringify(account)}`}. ${resetMessage}`
    : reset === null
      ? `${limit} reached. Reset time unknown.`
      : `${limit} resets at ${formatResetTime(reset, input.now)} (in ${duration})`;
  const fields = { message, resets_at: resetsAt, account };
  const body =
    input.provider === "claude"
      ? { type: "error", error: { type: "rate_limit_error", ...fields } }
      : {
          error: {
            type: fail
              ? (input.errorType ?? "usage_limit_reached")
              : "rate_limit_error",
            code: fail
              ? (input.errorCode ?? "usage_limit_reached")
              : "rate_limit_exceeded",
            ...fields,
          },
        };
  const headers = createProxyResponseHeaders(input.headers ?? {});
  clearRetryHeaders(headers);
  let retryAt = reset;
  if (!fail && retryAt === null && input.provider === "claude") {
    // Back off even on a bare rejection without inventing a model reset.
    const { rejected, unifiedReset } = claudeLimitHints(headers, input.now);
    if (rejected) {
      const cap = input.now + 60_000;
      retryAt = Math.min(unifiedReset ?? cap, cap);
    }
  }
  if (!fail && retryAt !== null) {
    headers.set("retry-after", String(Math.ceil((retryAt - input.now) / 1000)));
  }
  headers.set("content-type", "application/json");
  return Response.json(body, { status: 429, headers });
};

export const rewriteUsageLimitResponse = (input: {
  response: Response;
  provider: Provider;
  model: string;
  accountLabel: string | null;
  liveLimits: LiveLimits | null;
  errorPayload: unknown;
  now: number;
  mode?: LimitResponseMode;
}): Response | null => {
  if (input.response.status !== 429) return null;
  if (
    input.provider === "claude" &&
    requiresClaudeExtraUsage(input.response.headers, input.errorPayload)
  ) {
    const response = passthroughProxyResponse(input.response);
    clearRetryHeaders(response.headers);
    response.headers.set("x-should-retry", "false");
    return response;
  }
  const payload = isObjectRecord(input.errorPayload)
    ? input.errorPayload
    : null;
  const error = isObjectRecord(payload?.error) ? payload.error : null;
  const { errorType, errorCode } = readUpstreamErrorFields(payload);
  const seconds = nonnegativeNumber(error?.resets_in_seconds);
  const absolute = nonnegativeNumber(error?.resets_at);
  const bodyReset =
    futureTimestamp(
      seconds === null ? null : input.now + seconds * 1000,
      input.now
    ) ??
    futureTimestamp(absolute === null ? null : absolute * 1000, input.now) ??
    futureTimestamp(
      typeof error?.resets_at === "string" ? Date.parse(error.resets_at) : null,
      input.now
    );
  const resets = exhaustedResets(
    input.liveLimits,
    input.response.headers,
    input.provider,
    input.model,
    input.now
  );
  const bodyLimited =
    input.provider === "codex" &&
    [errorType, errorCode].includes("usage_limit_reached");
  const rejected =
    input.provider === "claude" &&
    input.response.headers.get("anthropic-ratelimit-unified-status") ===
      "rejected";
  if (!resets.length && !bodyLimited && !rejected) {
    if (input.mode !== "fail") return null;
    const retryAt = retryReset(input.response.headers, input.now);
    if (retryAt === null || retryAt - input.now <= 60_000) return null;
    const response = passthroughProxyResponse(input.response);
    response.headers.delete("retry-after");
    response.headers.delete("retry-after-ms");
    return response;
  }
  // Retry hints can describe throttling rather than the exhausted usage window.
  const resetsAt = latestReset(resets) ?? (bodyLimited ? bodyReset : null);
  const response = createUsageLimitResponse({
    provider: input.provider,
    accountLabel: input.accountLabel,
    resetsAt,
    now: input.now,
    headers: input.response.headers,
    errorType,
    errorCode,
    mode: input.mode ?? "wait",
  });
  input.response.body?.cancel().catch(() => undefined);
  return response;
};
