import { expect, spyOn, test } from "bun:test";
import { prepareClaudeProxyRequest } from "../../src/providers/proxies/claude-proxy";

const prepare = (bodyJson: unknown) =>
  prepareClaudeProxyRequest({
    requestUrl: new URL("https://kleis.test/anthropic/v1/messages"),
    headers: new Headers(),
    bodyText: JSON.stringify(bodyJson),
    bodyJson,
    accessToken: "fake-token",
    metadata: null,
  });

test("case, prefix and length collisions stay distinct and round-trip through JSON and SSE", async () => {
  const names = [
    "shell",
    "Shell",
    "mcp_Shell",
    "_Shell",
    "a".repeat(59),
    "a".repeat(60),
    "a".repeat(70),
    `${"a".repeat(70)}b`,
  ];
  const request = prepare({
    tools: names.map((name) => ({ name, input_schema: { type: "object" } })),
  });
  const upstream = (
    JSON.parse(request.bodyText) as { tools: { name: string }[] }
  ).tools.map((tool) => tool.name);
  expect(new Set(upstream).size).toBe(names.length);
  expect(upstream.every((name) => name.length <= 64)).toBe(true);
  const content = upstream.map((name) => ({
    type: "tool_use",
    id: name,
    name,
    input: {},
  }));
  const json = await request.transformResponse(
    Response.json({ type: "message", content })
  );
  expect(
    ((await json.json()) as { content: { name: string }[] }).content.map(
      (block) => block.name
    )
  ).toEqual(names);
  const sse = await request.transformResponse(
    new Response(
      content
        .map(
          (content_block) =>
            `data: ${JSON.stringify({ type: "content_block_start", content_block })}\n\n`
        )
        .join(""),
      { headers: { "content-type": "text/event-stream" } }
    )
  );
  const restored = (await sse.text())
    .trim()
    .split("\n\n")
    .map(
      (event) =>
        (JSON.parse(event.slice(6)) as { content_block: { name: string } })
          .content_block.name
    );
  expect(restored).toEqual(names);
});

test("refuses ambiguous shortened tool names before forwarding a request", () => {
  const digest = spyOn(Bun.CryptoHasher.prototype, "digest").mockReturnValue(
    "0".repeat(64)
  );
  try {
    expect(() =>
      prepare({ tools: [{ name: "a".repeat(70) }, { name: "a".repeat(71) }] })
    ).toThrow("map to the same upstream name");
  } finally {
    digest.mockRestore();
  }
});

// Pi and Claude Code send tool changes as blocks in a mid-conversation system
// message while the top-level tools stay fixed.
// https://github.com/earendil-works/pi/blob/31e801b2da2f006fd438de2623228bd31f34134d/packages/ai/src/api/anthropic-messages.ts#L1536-L1551
test("inline tool changes use upstream names and calls to added tools round-trip", async () => {
  const compaction = {
    type: "compaction",
    content: "Summary.",
    tool_changes: [
      {
        type: "tool_addition",
        tool: { type: "tool_definition", definition: { name: "mcp_Find" } },
      },
    ],
  };
  const request = prepare({
    tools: [
      { name: "read", input_schema: { type: "object" } },
      { name: "lazy", input_schema: { type: "object" }, defer_loading: true },
    ],
    messages: [
      { role: "assistant", content: [compaction] },
      { role: "user", content: "hi" },
      {
        role: "system",
        content: [
          {
            type: "tool_removal",
            tool: { type: "tool_reference", name: "read" },
          },
          {
            type: "tool_addition",
            tool: { type: "tool_reference", name: "lazy" },
          },
          {
            type: "tool_addition",
            tool: {
              type: "tool_definition",
              definition: { name: "grep", input_schema: { type: "object" } },
            },
          },
          {
            type: "tool_addition",
            tool: {
              type: "tool_definition",
              definition: { type: "web_search_20250305", name: "web_search" },
            },
          },
        ],
      },
      {
        role: "system",
        content: [
          {
            type: "tool_removal",
            tool: { type: "tool_reference", name: "web_search" },
          },
        ],
      },
    ],
  });
  const forwarded = JSON.parse(request.bodyText) as {
    tools: { name: string }[];
    messages: { content: unknown }[];
  };
  const [read, lazy] = forwarded.tools.map((tool) => tool.name);
  expect(forwarded.messages[0]?.content).toEqual([compaction]);
  expect(forwarded.messages[2]?.content).toEqual([
    { type: "tool_removal", tool: { type: "tool_reference", name: read } },
    { type: "tool_addition", tool: { type: "tool_reference", name: lazy } },
    {
      type: "tool_addition",
      tool: {
        type: "tool_definition",
        definition: { name: "mcp_Grep", input_schema: { type: "object" } },
      },
    },
    {
      type: "tool_addition",
      tool: {
        type: "tool_definition",
        definition: { type: "web_search_20250305", name: "web_search" },
      },
    },
  ]);
  expect(forwarded.messages[3]?.content).toEqual([
    {
      type: "tool_removal",
      tool: { type: "tool_reference", name: "web_search" },
    },
  ]);

  const response = await request.transformResponse(
    Response.json({
      type: "message",
      content: [{ type: "tool_use", id: "toolu_fake", name: "mcp_Grep" }],
    })
  );
  expect(
    ((await response.json()) as { content: { name: string }[] }).content[0]
      ?.name
  ).toBe("grep");
});
