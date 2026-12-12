import { expect, test } from "bun:test";
import { readClaudeLiveLimits } from "../../src/providers/account-tracking/live-limits";
import { readUpstreamErrorPayload } from "../../src/providers/proxies/upstream-error";
import { rewriteUsageLimitResponse } from "../../src/providers/proxies/usage-limit-response";

const now = Date.parse("2026-10-19T00:00:00Z");
const reset = now + 4 * 3_600_000;
const required = "Usage credits are required for this model.";
const creditsRequired = {
  message: "Fake model needs credits.",
  details: { error_code: "credits_required" },
};

test("a rejected model window gets its reset without exhausting the shared allowance", () => {
  const headers = new Headers({
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-representative-claim": "seven_day_opus",
    "anthropic-ratelimit-unified-reset": String(reset / 1000),
    "anthropic-ratelimit-unified-7d-utilization": "0.99999",
  });
  const windows = readClaudeLiveLimits(headers, {
    error: {
      message:
        "This request would exceed your account's rate limit. Please try again later.",
      details: { error_code: "extra_usage_out_of_credits" },
    },
  })?.windows;
  expect(windows?.seven_day?.utilization).toBeCloseTo(99.999, 3);
  expect(windows?.seven_day_opus).toEqual({
    utilization: 100,
    resetsAt: new Date(reset).toISOString(),
  });
  const terminal = readClaudeLiveLimits(headers, {
    error: { message: required },
  });
  expect(terminal?.windows.seven_day_opus).toBeUndefined();
});

const rejected = async (
  error: { message: string; details?: { error_code: string } },
  reason?: string
) => {
  const body = JSON.stringify(
    { type: "error", error: { type: "rate_limit_error", ...error } },
    null,
    2
  );
  const headers = new Headers({
    "content-type": "application/json",
    "x-request-id": "fake-request",
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-5h-utilization": "0.24",
    "anthropic-ratelimit-unified-5h-reset": String(reset / 1000),
    "retry-after": "61",
    "retry-after-ms": "61000",
    "x-ms-retry-after-ms": "61000",
    "x-should-retry": "true",
  });
  if (reason)
    headers.set("anthropic-ratelimit-unified-overage-disabled-reason", reason);
  const response = new Response(body, { status: 429, headers });
  const errorPayload = await readUpstreamErrorPayload(response);
  const liveLimits = readClaudeLiveLimits(response.headers, errorPayload);
  return {
    body,
    response,
    liveLimits,
    errorPayload,
    now,
    provider: "claude",
    accountLabel: null,
    model: "claude-fake",
  } as const;
};

test("a Claude feature requiring extra usage keeps its error and measured usage despite a rejected claim", async () => {
  for (const [mode, error] of [
    ["wait", { message: required }],
    ["fail", { message: "Extra usage is required for long context requests." }],
    ["wait", creditsRequired],
  ] as const) {
    const input = await rejected(error);
    const response =
      rewriteUsageLimitResponse({ ...input, mode }) ?? input.response;
    expect(response.status).toBe(429);
    expect(await response.text()).toBe(input.body);
    expect(response.headers.get("x-request-id")).toBe("fake-request");
    expect(
      [...response.headers].filter(([name]) => name.includes("retry"))
    ).toEqual([["x-should-retry", "false"]]);
    expect(input.liveLimits?.windows.five_hour).toEqual({
      utilization: 24,
      resetsAt: new Date(reset).toISOString(),
    });
  }
});

test("billing lookup failures, temporary holds and exhausted credits keep the Claude quota wait", async () => {
  for (const input of [
    await rejected(creditsRequired, "fetch_error"),
    await rejected({ message: required }, "org_level_disabled_until"),
    await rejected({ message: "Rate limit exceeded." }, "out_of_credits"),
    await rejected({
      message: required,
      details: { error_code: "extra_usage_out_of_credits" },
    }),
  ]) {
    const response = rewriteUsageLimitResponse(input);
    expect(response?.headers.get("retry-after")).toBe("14400");
    expect(input.liveLimits?.windows.five_hour?.utilization).toBe(100);
  }
});
