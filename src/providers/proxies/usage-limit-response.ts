import type { Provider } from "../../db/schema";
import { getObjectProperty, isObjectRecord } from "../../utils/object";
import {
  claudeWindowScope,
  limitAppliesToModel,
  type LimitScope,
} from "../account-tracking/limit-scope";
import type { LiveLimits } from "../account-tracking/live-limits";
import { requiresClaudeExtraUsage } from "../claude-extra-usage";
import {
  createProxyResponseHeaders,
  passthroughProxyResponse,
} from "./response";
import { readUpstreamErrorFields } from "./upstream-error";

export type LimitResponseMode = "wait" | "fail";

type UsageLimitInput = {
  response: Response;
  provider: Provider;
  model: string;
  liveLimits: LiveLimits | null;
  errorPayload: unknown;
  now: number;
};

export type UsageLimitBlocker = {
  scope:
    | Exclude<LimitScope, { kind: "unknown" }>
    | { kind: "exact"; model: string; activeLimit?: string };
  resetsAt: number | null;
};

type LimitRewrite = ReturnType<typeof readUpstreamErrorFields> & {
  resetsAt: number | null;
};

export type UsageLimitClassification =
  | { kind: "other" }
  | { kind: "terminal" }
  | {
      kind: "throttle" | "unreadable" | "wait-only";
      rewrite: LimitRewrite | null;
    }
  | {
      kind: "exhausted";
      blockers: UsageLimitBlocker[];
      resetsAt: number | null;
      rewrite: LimitRewrite | null;
    };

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

const codexBodyReset = (payload: unknown, now: number) => {
  const error = getObjectProperty(payload, "error");
  const seconds = nonnegativeNumber(error?.resets_in_seconds);
  const absolute = nonnegativeNumber(error?.resets_at);
  return (
    futureTimestamp(seconds === null ? null : now + seconds * 1000, now) ??
    futureTimestamp(absolute === null ? null : absolute * 1000, now) ??
    futureTimestamp(
      typeof error?.resets_at === "string" ? Date.parse(error.resets_at) : null,
      now
    )
  );
};

const usageLimits = (
  input: UsageLimitInput,
  bodyLimited: boolean
): {
  rejected: boolean;
  blockers: UsageLimitBlocker[];
  fallback?: number | null;
} => {
  const { liveLimits, model, now } = input;
  const { headers } = input.response;
  const blockers: UsageLimitBlocker[] = [];
  if (input.provider === "claude") {
    const hints = claudeLimitHints(headers, now);
    const { rejected, claim } = hints;
    const applicable = (key: string) => {
      const scope = claudeWindowScope(key);
      return scope.kind !== "unknown" && limitAppliesToModel(scope, model)
        ? scope
        : null;
    };
    const windows = liveLimits?.provider === "claude" ? liveLimits.windows : {};
    // Live limits already assign unambiguous unified resets to rejected claims.
    let unifiedReset = rejected && claim ? null : hints.unifiedReset;
    let unrelated = false;
    for (const [key, window] of Object.entries(windows)) {
      if (key === claim) continue;
      const at = futureTimestamp(Date.parse(window.resetsAt ?? ""), now);
      const full = (window.utilization ?? 0) >= 100;
      const scope = applicable(key);
      if (full && scope) {
        if (at !== null || !window.resetsAt)
          blockers.push({ scope, resetsAt: at });
        continue;
      }
      if (full) unrelated = true;
      if (at !== null && at === unifiedReset) {
        // A unified hint can repeat a window that doesn't block this model.
        unifiedReset = null;
        unrelated = true;
      }
    }
    // A rejected claim is itself evidence of exhaustion, even without a reading.
    const { utilization, resetsAt } = windows[claim] ?? {};
    const scope = applicable(claim);
    const claimedReset =
      scope && (rejected || (utilization ?? 0) >= 100)
        ? futureTimestamp(resetsAt ? Date.parse(resetsAt) : unifiedReset, now)
        : null;
    if (!rejected && claimedReset === null) return { rejected, blockers: [] };
    if (scope) blockers.push({ scope, resetsAt: claimedReset });
    if (!claim && !unrelated && !blockers.length && unifiedReset !== null) {
      blockers.push({
        scope: { kind: "exact", model },
        resetsAt: unifiedReset,
      });
    }
    return { rejected, blockers, fallback: claim ? null : unifiedReset };
  }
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
  const scope: UsageLimitBlocker["scope"] =
    named === "codex"
      ? { kind: "all" }
      : { kind: "exact", model, activeLimit: named };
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
    if (
      reset !== null ||
      (bodyLimited && absolute === null && relative === null)
    )
      blockers.push({ scope, resetsAt: reset });
  }
  const fallback = bodyLimited ? codexBodyReset(input.errorPayload, now) : null;
  if (bodyLimited && !blockers.length) {
    blockers.push({
      scope: scope.kind === "all" ? { kind: "exact", model } : scope,
      resetsAt: fallback,
    });
  }
  return { rejected: bodyLimited, blockers, fallback };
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
  // Claude's SDK checks the veto before the 429 status, even with Retry-After.
  const retry = headers.get("x-should-retry")?.toLowerCase();
  clearRetryHeaders(headers);
  if (
    input.provider === "claude" &&
    (retry === "false" || (!fail && retry === "true"))
  )
    headers.set("x-should-retry", retry);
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

// The log-safe error fields drop unknown codes. A conflicting billing or
// throttle code must still veto replay, even alongside a recognized type.
const isQuotaError = (input: UsageLimitInput, rejected: boolean): boolean => {
  const { errorPayload: payload, provider, response } = input;
  if (!isObjectRecord(payload) || !isObjectRecord(payload.error)) return false;
  const { error } = payload;
  const details = getObjectProperty(error, "details");
  if (
    (payload.type !== undefined && payload.type !== "error") ||
    (error.message !== undefined && typeof error.message !== "string") ||
    (error.details != null && !details) ||
    response.bodyUsed ||
    response.body?.locked ||
    response.headers.get("x-should-retry")?.toLowerCase() === "false"
  )
    return false;

  const codes = [error.code, payload.code, error.error_code, details?.code];
  if (provider === "codex") {
    const usage = "usage_limit_reached";
    return (
      (error.type == null ||
        error.type === "rate_limit_error" ||
        error.type === usage) &&
      (error.type === usage || error.code === usage) &&
      [...codes, details?.error_code].every(
        (code) => code == null || code === usage
      )
    );
  }
  if (
    !rejected ||
    error.type !== "rate_limit_error" ||
    codes.some((code) => code != null)
  )
    return false;

  const header = (name: string) =>
    response.headers.get(`anthropic-ratelimit-unified-${name}`);
  const claim = header("representative-claim")?.trim();
  const overage = header("overage-status");
  const reason = header("overage-disabled-reason");
  // Disabled credits can accompany a plan limit. Spend caps, lookup failures
  // and a credit balance alone don't establish which plan window refused us.
  if (
    (overage && overage !== "rejected") ||
    header("overage-in-use") === "true" ||
    header("overage-daily-cap-paused") === "true"
  )
    return false;
  if (!claim) return !reason && !overage && details?.error_code == null;
  return (
    limitAppliesToModel(claudeWindowScope(claim), input.model) &&
    (reason === null ||
      reason === "org_level_disabled" ||
      reason === "overage_not_provisioned" ||
      reason === "out_of_credits") &&
    (details?.error_code == null ||
      details.error_code === "extra_usage_out_of_credits")
  );
};

// Only call for upstream HTTP responses, before sending anything downstream.
export const classifyUsageLimit = (
  input: UsageLimitInput
): UsageLimitClassification => {
  const { response, provider, errorPayload } = input;
  if (response.status !== 429) return { kind: "other" };
  if (
    provider === "claude" &&
    requiresClaudeExtraUsage(response.headers, errorPayload)
  )
    return { kind: "terminal" };
  const fields = readUpstreamErrorFields(errorPayload);
  const bodyLimited =
    provider === "codex" &&
    [fields.errorType, fields.errorCode].includes("usage_limit_reached");
  const { rejected, blockers, fallback } = usageLimits(input, bodyLimited);
  const resetsAt =
    latestReset(blockers.map((block) => block.resetsAt)) ?? fallback ?? null;
  const rewrite = rejected || blockers.length ? { ...fields, resetsAt } : null;
  if (errorPayload == null) return { kind: "unreadable", rewrite };
  if (blockers.length && isQuotaError(input, rejected))
    return { kind: "exhausted", blockers, resetsAt, rewrite };
  return { kind: rewrite ? "wait-only" : "throttle", rewrite };
};

export const rewriteUsageLimitResponse = (
  input: UsageLimitInput & {
    accountLabel: string | null;
    mode?: LimitResponseMode;
  },
  classification = classifyUsageLimit(input)
): Response | null => {
  if (classification.kind === "other") return null;
  if (classification.kind === "terminal") {
    const response = passthroughProxyResponse(input.response);
    clearRetryHeaders(response.headers);
    response.headers.set("x-should-retry", "false");
    return response;
  }
  if (!classification.rewrite) {
    if (input.mode !== "fail") return null;
    const retryAt = retryReset(input.response.headers, input.now);
    if (retryAt === null || retryAt - input.now <= 60_000) return null;
    const response = passthroughProxyResponse(input.response);
    response.headers.delete("retry-after");
    response.headers.delete("retry-after-ms");
    return response;
  }
  const response = createUsageLimitResponse({
    provider: input.provider,
    accountLabel: input.accountLabel,
    ...classification.rewrite,
    now: input.now,
    headers: input.response.headers,
    mode: input.mode ?? "wait",
  });
  input.response.body?.cancel().catch(() => undefined);
  return response;
};
