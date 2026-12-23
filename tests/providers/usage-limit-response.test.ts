import { expect, test } from "bun:test";
import { readClaudeLiveLimits } from "../../src/providers/account-tracking/live-limits";
import {
  classifyUsageLimit,
  rewriteUsageLimitResponse,
} from "../../src/providers/proxies/usage-limit-response";

const now = Date.parse("2026-10-19T00:00:00Z");
const later = (seconds: number) => String(now / 1000 + seconds);
const rejected = { "anthropic-ratelimit-unified-status": "rejected" };
// Weekly refusal headers: https://github.com/anthropics/claude-code/issues/103820
const weekly = {
  ...rejected,
  "anthropic-ratelimit-unified-representative-claim": "seven_day",
  "anthropic-ratelimit-unified-overage-disabled-reason": "org_level_disabled",
  "anthropic-ratelimit-unified-overage-status": "rejected",
  "anthropic-ratelimit-unified-7d-utilization": "1.0",
  "anthropic-ratelimit-unified-7d-reset": later(56482),
  "anthropic-ratelimit-unified-reset": later(56482),
  "retry-after": "56482",
  "x-should-retry": "true",
};
const rate = { type: "rate_limit_error" };
const rateError = { error: rate };
const usage = { type: "usage_limit_reached" };
const full = {
  "x-codex-primary-used-percent": "100",
  "x-codex-primary-reset-at": later(3600),
};

const refusal = (
  provider: "claude" | "codex",
  errorPayload: unknown,
  headers: HeadersInit,
  status = 429
) => {
  const response = Response.json(errorPayload, { status, headers });
  return {
    provider,
    response,
    errorPayload,
    now,
    accountLabel: null,
    model: provider === "claude" ? "claude-opus-5" : "gpt-test",
    liveLimits:
      provider === "claude"
        ? readClaudeLiveLimits(response.headers, errorPayload)
        : null,
  };
};

test("a client wait alone cannot justify replaying an unreadable or ambiguous refusal", () => {
  for (const payload of [
    null,
    {},
    { error: [] },
    { error: { type: "unknown" } },
    { error: { ...rate, message: {} } },
  ]) {
    const input = refusal("claude", payload, {
      ...rejected,
      "anthropic-ratelimit-unified-reset": later(3600),
    });
    const decision = classifyUsageLimit(input);
    expect(decision.kind).toBe(payload === null ? "unreadable" : "wait-only");
    expect(
      rewriteUsageLimitResponse(input, decision)?.headers.get("retry-after")
    ).toBe("3600");
  }
});

test("a throttle, conflicting code or retry veto stays off the replay path even with full windows", () => {
  const claim = {
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-5h-utilization": "1",
    "anthropic-ratelimit-unified-5h-reset": later(3600),
  };
  for (const input of [
    refusal("claude", rateError, claim),
    refusal("codex", { error: { ...rate, code: "rate_limit_exceeded" } }, full),
    refusal("codex", { error: { ...usage, code: "insufficient_quota" } }, full),
    refusal("codex", { error: usage }, { ...full, "x-should-retry": "false" }),
    refusal("codex", { response: { error: usage } }, full),
  ])
    expect(classifyUsageLimit(input).kind).toBe("wait-only");
});

test("only HTTP 429s can establish exhaustion and long retry hints are not proof", () => {
  expect(
    classifyUsageLimit(refusal("codex", { error: usage }, full, 200)).kind
  ).toBe("other");
  const input = refusal("claude", rateError, { "retry-after": "600" });
  expect(classifyUsageLimit(input).kind).toBe("throttle");
});

test("Claude keeps retry vetoes in both modes and positive hints only in wait mode", () => {
  for (const [mode, retry, expected] of [
    ["wait", "true", "true"],
    ["wait", "false", "false"],
    ["fail", "false", "false"],
    ["fail", "true", null],
  ] as const) {
    const input = refusal("claude", rateError, {
      ...weekly,
      "x-should-retry": retry,
    });
    const decision = classifyUsageLimit(input);
    expect(decision.kind).toBe(retry === "true" ? "exhausted" : "wait-only");
    const response = rewriteUsageLimitResponse({ ...input, mode }, decision);
    expect(response?.headers.get("x-should-retry")).toBe(expected);
    expect(response?.headers.get("retry-after")).toBe(
      mode === "wait" ? "56482" : null
    );
  }
});

test("Claude billing conflicts veto replay even alongside a full plan window", () => {
  // https://platform.claude.com/docs/en/api/rate-limits#reaching-your-spend-cap
  const details = { error_code: "enforced_spend_limit_reached" };
  const cap = refusal("claude", { error: { ...rate, details } }, weekly);
  expect(classifyUsageLimit(cap).kind).toBe("wait-only");
  for (const [key, value] of [
    ["overage-disabled-reason", "org_spend_cap_reached"],
    ["overage-disabled-reason", "fetch_error"],
    ["overage-disabled-reason", "unknown"],
    ["representative-claim", "overage"],
    ["overage-status", "allowed"],
    ["overage-in-use", "true"],
    ["overage-daily-cap-paused", "true"],
  ] as const) {
    const headers = {
      ...weekly,
      [`anthropic-ratelimit-unified-${key}`]: value,
    };
    expect(classifyUsageLimit(refusal("claude", rateError, headers)).kind).toBe(
      "wait-only"
    );
  }
});

test("required Claude extra usage wins over rejection; depleted credits alone cannot authorize replay", () => {
  const required = { error: { ...rate, message: "Extra usage is required." } };
  const held = {
    ...rejected,
    "anthropic-ratelimit-unified-overage-disabled-reason":
      "org_level_disabled_until",
  };
  expect(classifyUsageLimit(refusal("claude", required, rejected)).kind).toBe(
    "terminal"
  );
  expect(classifyUsageLimit(refusal("claude", required, held)).kind).toBe(
    "wait-only"
  );
  const credits = {
    error: { ...rate, details: { error_code: "extra_usage_out_of_credits" } },
  };
  expect(classifyUsageLimit(refusal("claude", credits, {})).kind).toBe(
    "throttle"
  );
  const unscoped = {
    ...rejected,
    "anthropic-ratelimit-unified-reset": later(3600),
  };
  expect(classifyUsageLimit(refusal("claude", credits, unscoped)).kind).toBe(
    "wait-only"
  );
  expect(classifyUsageLimit(refusal("claude", rateError, rejected)).kind).toBe(
    "wait-only"
  );
});

test("Claude keeps shared and model resets separate and skips unrelated, unknown and rounded windows", () => {
  const headers = {
    ...rejected,
    "anthropic-ratelimit-unified-representative-claim": "seven_day_opus",
    "anthropic-ratelimit-unified-5h-utilization": "1",
    "anthropic-ratelimit-unified-5h-reset": later(3600),
    "anthropic-ratelimit-unified-7d-utilization": "0.99999",
    "anthropic-ratelimit-unified-7d-reset": later(10800),
    "anthropic-ratelimit-unified-7d_oi-utilization": "1",
    "anthropic-ratelimit-unified-7d_oi-reset": later(14400),
  };
  const sharedReset = now + 3600000;
  for (const [hint, modelReset] of [
    [7200, now + 7200000],
    [3600, null],
  ] as const) {
    const limits = {
      ...headers,
      "anthropic-ratelimit-unified-reset": later(hint),
    };
    const decision = classifyUsageLimit(refusal("claude", rateError, limits));
    expect(decision).toMatchObject({
      kind: "exhausted",
      resetsAt: modelReset ?? sharedReset,
      blockers: [
        { scope: { kind: "all" }, resetsAt: sharedReset },
        {
          scope: { kind: "model", models: ["claude-opus"] },
          resetsAt: modelReset,
        },
      ],
    });
  }
  for (const claim of ["seven_day_overage_included", "seven_day_unknown", ""]) {
    const input = refusal("claude", rateError, {
      ...headers,
      "anthropic-ratelimit-unified-representative-claim": claim,
      "anthropic-ratelimit-unified-5h-utilization": "0.5",
      "anthropic-ratelimit-unified-reset": later(14400),
    });
    expect(classifyUsageLimit(input).kind).toBe("wait-only");
  }
});

test("a named Codex family only rests this exact model, including when it reports on default windows", () => {
  const named = {
    ...full,
    "x-codex-active-limit": "CODEX_TEST",
    "x-codex-test-secondary-used-percent": "100",
    "x-codex-test-secondary-reset-after-seconds": "900",
  };
  const premium = { ...full, "x-codex-active-limit": "premium" };
  const exact = { kind: "exact", model: "gpt-test" };
  const error = { ...usage, resets_in_seconds: 120 };
  for (const [headers, scope, seconds] of [
    [named, { ...exact, activeLimit: "codex-test" }, 900],
    [premium, { ...exact, activeLimit: "codex-premium" }, 3600],
    [full, { kind: "all" }, 3600],
    [{}, exact, 120],
  ] as const) {
    const decision = classifyUsageLimit(refusal("codex", { error }, headers));
    expect(decision).toMatchObject({
      kind: "exhausted",
      blockers: [{ scope, resetsAt: now + seconds * 1000 }],
    });
  }
});
