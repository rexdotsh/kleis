import { expect, test } from "bun:test";
import { prepareClaudeProxyRequest } from "../../src/providers/proxies/claude-proxy";
import { prepareCodexProxyRequest } from "../../src/providers/proxies/codex-proxy";
import { createUsageLimitResponse } from "../../src/providers/proxies/usage-limit-response";

const headers = new Headers({ "request-id": "trace" });
headers.append("Set-Cookie", "session=fake; HttpOnly");
headers.append("Set-Cookie", "other=fake; Secure");

test.each([
  ["codex", 200, "application/json", "{}"],
  ["claude", 200, "text/event-stream", 'data: {"type":"message_stop"}\n\n'],
  ["codex", 502, "text/plain", "unavailable"],
  ["codex", 204, null, null],
  ["claude", 204, null, null],
] as const)(
  "%s strips upstream cookies on HTTP %i",
  async (provider, status, type, body) => {
    const response = new Response(body, { status, headers });
    if (type) response.headers.set("content-type", type);
    const input = {
      headers: new Headers(),
      accessToken: "fake",
      metadata: null,
      bodyJson: { stream: true },
      bodyText: '{"stream":true}',
    };
    const proxy =
      provider === "codex"
        ? prepareCodexProxyRequest({ ...input, accountId: null })
        : prepareClaudeProxyRequest({
            ...input,
            requestUrl: new URL("https://example.test/anthropic/v1/messages"),
          });
    const result = await proxy.transformResponse(response);
    expect(await result.text()).toBe(body ?? "");
    expect(result.status).toBe(status);
    expect(result.headers.getSetCookie()).toEqual([]);
    expect(result.headers.get("request-id")).toBe("trace");
  }
);

test("rewritten usage limits strip upstream cookies", () => {
  const result = createUsageLimitResponse({
    headers,
    provider: "claude",
    accountLabel: null,
    resetsAt: null,
    now: Date.now(),
  });
  expect(result.headers.getSetCookie()).toEqual([]);
});
