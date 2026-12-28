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

const addition = (definition: object) => ({
  type: "tool_addition",
  tool: { type: "tool_definition", definition },
});

const reference = (type: "tool_addition" | "tool_removal", name: string) => ({
  type,
  tool: { type: "tool_reference", name },
});

test("pi's inline references and redefinitions use the initial tool's name", () => {
  const initial = { name: "read", input_schema: { type: "object" } };
  const text = { type: "text", text: "use read" };
  const update = (name: string) => ({
    role: "system",
    content: [
      text,
      reference("tool_removal", name),
      reference("tool_addition", name),
      addition({ ...initial, name, description: "read a file" }),
    ],
  });
  const request = prepare({
    system: [text],
    tools: [initial],
    messages: [update("read")],
  });
  expect(JSON.parse(request.bodyText)).toMatchObject({
    system: expect.arrayContaining([text]),
    tools: [{ ...initial, name: "mcp_Read" }],
    messages: [update("mcp_Read")],
  });
});

test("a fixed-name definition applies only from its position until redefinition", () => {
  const call = (name: string) => ({ type: "tool_use", name, input: {} });
  const fixed = addition({ type: "bash_20250124", name: "bash" });
  const custom = (name: string) =>
    addition({ name, input_schema: { type: "object" } });
  const mcp = {
    type: "tool_removal",
    tool: { type: "mcp_tool_reference", server_name: "local", name: "bash" },
  };
  const request = prepare({
    messages: [
      { role: "assistant", content: [call("bash")] },
      { role: "system", content: [fixed] },
      { role: "assistant", content: [call("bash")] },
      {
        role: "system",
        content: [reference("tool_removal", "bash"), custom("bash"), mcp],
      },
    ],
  });
  expect(JSON.parse(request.bodyText)).toMatchObject({
    messages: [
      { content: [call("mcp_Bash")] },
      { content: [fixed] },
      { content: [call("bash")] },
      { content: [reference("tool_removal", "bash"), custom("mcp_Bash"), mcp] },
    ],
  });
});

test("case, prefix and length collisions stay distinct and round-trip through JSON and SSE", async () => {
  const initialNames = [
    "shell",
    "Shell",
    "mcp_Shell",
    "_Shell",
    "a".repeat(59),
    "a".repeat(60),
    "a".repeat(70),
  ];
  const lateName = `${"a".repeat(70)}b`;
  const names = [...initialNames, lateName];
  const tool = (name: string) => ({ name, input_schema: { type: "object" } });
  const request = prepare({
    tools: initialNames.map(tool),
    messages: [{ role: "system", content: [addition(tool(lateName))] }],
  });
  const body = JSON.parse(request.bodyText) as {
    tools: { name: string }[];
    messages: [{ content: [{ tool: { definition: { name: string } } }] }];
  };
  const upstream = [
    ...body.tools.map((tool) => tool.name),
    body.messages[0].content[0].tool.definition.name,
  ];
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
