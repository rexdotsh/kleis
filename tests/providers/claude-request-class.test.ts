import { expect, test } from "bun:test";
import { prepareClaudeProxyRequest } from "../../src/providers/proxies/claude-proxy";

const upstreamClasses = (code?: string, firstParty?: string) => {
  const headers = new Headers();
  if (code) headers.set("x-claude-code-request-class", code);
  if (firstParty) headers.set("x-claude-1p-request-class", firstParty);
  prepareClaudeProxyRequest({
    requestUrl: new URL("https://kleis.test/anthropic/v1/messages"),
    headers,
    bodyText: "{}",
    bodyJson: {},
    accessToken: "fake-token",
    metadata: null,
  });
  return [
    headers.get("x-claude-code-request-class"),
    headers.get("x-claude-1p-request-class"),
  ];
};

test("Claude title and subagent requests keep their distinct class pairs", () => {
  for (const pair of [
    ["auxiliary", "summary-extraction"],
    ["subagent", "blocking-subagent"],
  ] as const) {
    expect(upstreamClasses(...pair)).toEqual(pair);
  }
});

test("Claude drops both labels when the pair is incomplete, unknown or mismatched", () => {
  const unlabelled = upstreamClasses();
  expect(upstreamClasses("subagent")).toEqual(unlabelled);
  expect(upstreamClasses("sdk", "custom")).toEqual(unlabelled);
  expect(upstreamClasses("subagent", "summary-extraction")).toEqual(unlabelled);
});
