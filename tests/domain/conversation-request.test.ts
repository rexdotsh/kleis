import { expect, test } from "bun:test";

import {
  bindingIdForSession,
  classifyTurn,
  compactionDigest,
  mainFingerprint,
  readConversationRequest,
} from "../../src/domain/providers/conversation-request";

const openCode = {
  "x-opencode-session-id": "child",
  "x-session-affinity": "parent",
};
const claudeCode = { "x-claude-code-session-id": "session" };
const turn = (
  headers: Record<string, string> = openCode,
  body: Record<string, unknown> = {},
  provider: "claude" | "codex" = "claude"
) => {
  const request = readConversationRequest(provider, {
    apiKeyId: "key",
    headers: new Headers(headers),
    body: { system: "instructions", tools: [{ name: "read" }], ...body },
  });
  if (!request) throw new Error("Expected a bound request");
  return request;
};

test("OpenCode children bind by their own ID even when every other hint is the parent", () => {
  for (const provider of ["claude", "codex"] as const) {
    const request = turn(
      { ...openCode, session_id: "parent" },
      {
        prompt_cache_key: "parent",
        metadata: { user_id: '{"session_id":"parent"}' },
      },
      provider
    );
    expect(request.id).toBe(bindingIdForSession("key", provider, "child"));
    expect(request.parentId).toBe(
      bindingIdForSession("key", provider, "parent")
    );
    expect(request.id).not.toBe(
      bindingIdForSession("other", provider, "child")
    );
    expect(request.forkParentId).toBeNull();
  }
  expect(turn().id).not.toBe(turn(openCode, {}, "codex").id);
});

test("untrusted session and agent IDs cannot alias one another or expose raw values", () => {
  const request = turn(
    { ...claudeCode, ...openCode },
    { agent_id: "agent:private" }
  );
  expect(request.parentId).toBe(turn(claudeCode).id);
  expect(request.id).not.toBe(
    bindingIdForSession("key", "claude", "session:agent", "private")
  );
  expect(JSON.stringify(request)).not.toContain("agent:private");
});

test("shared history and malformed metadata never stand in for a session", () => {
  for (const user_id of [
    undefined,
    "customer",
    "{",
    '{"session_id":42}',
    '{"session_id":" "}',
  ]) {
    expect(
      readConversationRequest("claude", {
        apiKeyId: "key",
        headers: new Headers(),
        body: {
          messages: [{ role: "user", content: "same" }],
          metadata: { user_id },
        },
      })
    ).toBeNull();
  }
});

test("a tool-bearing prefix qualifies one turn after a substantial response, independently of model and history", () => {
  const initial = turn();
  expect(classifyTurn(initial, null)).toBe("seed");
  expect(mainFingerprint(initial, 4095)).toBeNull();
  const binding = mainFingerprint(initial, 4096);
  const summary = turn(openCode, {
    model: "other",
    messages: [{ role: "user", content: "summarize" }],
  });
  expect(classifyTurn(summary, binding)).toBe("main");
  const title = turn(openCode, { tools: [] });
  expect(classifyTurn(title, binding)).toBe("side");
  expect(mainFingerprint(title, 10_000)).toBeNull();
  for (const change of [
    { system: "changed" },
    { tools: [{ name: "write" }] },
  ]) {
    const next = turn(openCode, change);
    expect(classifyTurn(next, binding)).toBe("seed");
    expect(classifyTurn(next, mainFingerprint(next, 6000))).toBe("main");
  }
});

test("only an agent's own turns qualify for its binding, including nested workflow forks", () => {
  const parent = turn(claudeCode, { subagent_id: "outer" });
  for (const kind of ["subagent", "workflow"]) {
    const headers = { ...claudeCode, "x-claude-code-request-class": kind };
    expect(classifyTurn(turn(headers), null)).toBe("side");
    const fork = turn(
      {
        ...headers,
        "x-claude-code-agent-type": "fork",
        "x-claude-code-agent-id": "inner",
        "x-claude-code-parent-agent-id": "outer",
      },
      { agent_id: "outer" }
    );
    expect(fork.forkParentId).toBe(parent.id);
    expect(fork.id).not.toBe(parent.id);
    expect(classifyTurn(fork, null)).toBe("main");
  }
});

test("Claude sessions without a request class learn and match the main shape", () => {
  const metadata = { user_id: '{"session_id":"session"}' };
  const fromMetadata = turn({}, { metadata });
  const fromHeader = turn(claudeCode);
  expect(fromMetadata.id).toBe(fromHeader.id);
  expect(fromMetadata.client).toBe("unknown");
  for (const initial of [fromHeader, fromMetadata]) {
    expect(classifyTurn(initial, null)).toBe("seed");
    const binding = mainFingerprint(initial, 6000);
    expect(classifyTurn(initial, binding)).toBe("main");
  }
  const title = turn(claudeCode, { tools: [] });
  expect(classifyTurn(title, mainFingerprint(fromHeader, 6000))).toBe("side");
});

test("explicit Claude Code classifications take precedence over the main shape", () => {
  const main = { ...claudeCode, "x-claude-code-request-class": "main" };
  expect(classifyTurn(turn(main, { tools: [] }), null)).toBe("main");
  const binding = mainFingerprint(turn(main), 20_000);
  for (const headers of [
    { ...main, "x-claude-code-compaction": "auto" },
    { ...main, "x-claude-code-request-class": "auxiliary" },
    { ...main, "x-claude-code-request-class": "compaction" },
  ]) {
    const request = turn(headers, { agent_id: "inner" });
    expect(classifyTurn(request, binding)).toBe("side");
    expect(mainFingerprint(request, 10_000)).toBeNull();
  }
});

test("server compaction matches complete assistant blocks by exact content, ignoring replay annotations", () => {
  const first = { type: "compaction", content: "old" };
  const last = { type: "compaction", content: "new private summary" };
  const request = turn(openCode, {
    messages: [
      {
        role: "assistant",
        content: [first, { type: "compaction", content: null }],
      },
      { role: "user", content: [{ type: "compaction", content: "fake" }] },
      {
        role: "assistant",
        content: [{ ...last, cache_control: { type: "ephemeral" } }],
      },
    ],
  });
  expect(request.compactionDigests).toEqual([
    compactionDigest(first),
    compactionDigest(last),
  ]);
  expect(request.compactionDigests).not.toContain(
    compactionDigest({ ...last, content: `${last.content} ` })
  );
  expect(JSON.stringify(request)).not.toContain(last.content);
});
