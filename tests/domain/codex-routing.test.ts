import { describe, expect, test } from "bun:test";

import {
  codexModelAccessFor,
  isPortableCodexRequest,
} from "../../src/domain/routing/codex";

const model = "gpt-test";
const user = { role: "user", content: "Hello" };
const request = {
  route: { provider: "codex", endpoint: "responses" },
  sessionId: "new-session",
  headers: new Headers({ "x-session-affinity": "parent" }),
  body: { model, input: "Hello" },
} as const;
const tool = { type: "function", name: "read" };

describe("Codex request portability", () => {
  test("literal text, local tool definitions and a request for future reasoning are self-contained", () => {
    expect(isPortableCodexRequest(request)).toBe(true);
    const body = {
      model,
      input: [
        { role: "system", content: "Help" },
        {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "Be brief" }],
        },
        user,
      ],
      stream: true,
      store: false,
      tools: [
        {
          ...tool,
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
          },
        },
      ],
      reasoning: { effort: "high", summary: "auto" },
      include: ["reasoning.encrypted_content"],
    };
    expect(isPortableCodexRequest({ ...request, body })).toBe(true);
  });

  test("a stable identity and ordinary Responses route are required even for plain text", () => {
    expect(isPortableCodexRequest({ ...request, sessionId: null })).toBe(false);
    expect(
      isPortableCodexRequest({
        ...request,
        route: { ...request.route, operation: "compact" },
      })
    ).toBe(false);
    for (const name of [
      "x-codex-turn-state",
      "x-codex-turn-metadata",
      "conversation_id",
    ]) {
      expect(
        isPortableCodexRequest({
          ...request,
          headers: new Headers({ [name]: "state" }),
        })
      ).toBe(false);
    }
  });

  test.each([
    { role: "assistant", content: "Prior answer" },
    { type: "function_call", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "c", output: "ok" },
    { type: "item_reference", id: "remote" },
    { type: "reasoning", encrypted_content: "seal" },
    { type: "compaction", encrypted_content: "checkpoint" },
    { ...user, id: "remote" },
    { ...user, type: "unknown" },
    { ...user, content: [{ type: "input_file", file_id: "remote" }] },
    {
      ...user,
      content: [
        { type: "input_text", text: "Hello", encrypted_content: "seal" },
      ],
    },
  ])(
    "a new session with inherited or unknown input is not portable: %j",
    (item) => {
      const body = { model, input: [item, user] };
      expect(isPortableCodexRequest({ ...request, body })).toBe(false);
    }
  );

  test.each([
    { input: null },
    { input: [] },
    { previous_response_id: "prior" },
    { conversation: { id: "prior" } },
    { context_management: [{ type: "compaction" }] },
    { client_metadata: { "x-codex-turn-state": "state" } },
    { prompt: { id: "remote" } },
    { reasoning: { encrypted_content: "seal" } },
    { tools: [{ type: "file_search", vector_store_ids: ["remote"] }] },
    {
      tools: [
        { ...tool, parameters: { anyOf: [{ encrypted_content: "seal" }] } },
      ],
    },
    {
      tools: [{ ...tool, parameters: { $ref: "https://example.com/schema" } }],
    },
    { unknown: true },
  ])("state elsewhere in the request also prevents placement: %j", (fields) => {
    const body = { ...request.body, ...fields };
    expect(isPortableCodexRequest({ ...request, body })).toBe(false);
  });
});

const account = {
  id: "seat-a",
  provider: "codex",
  accountId: "team",
  accountUserId: "member-a",
  createdAt: 0,
  updatedAt: 1,
  metadata: null,
} as const;
const denial = {
  detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.`,
};

describe("Codex staged access", () => {
  test("success belongs only to this database, account identity and exact upstream model", () => {
    const db = {};
    codexModelAccessFor(db).recordSuccess(account, model);
    const cache = codexModelAccessFor(db);
    expect(cache.get(account, model)).toBe("supported");
    expect(cache.get(account, `${model}-mini`)).toBe("unknown");
    expect(cache.get({ ...account, id: "seat-b" }, model)).toBe("unknown");
    expect(cache.get({ ...account, accountUserId: "member-b" }, model)).toBe(
      "unknown"
    );
    expect(cache.get({ ...account, accountId: "other" }, model)).toBe(
      "unknown"
    );
    expect(codexModelAccessFor({}).get(account, model)).toBe("unknown");
  });

  test("an unidentifiable workspace member cannot inherit an earlier login's denial", () => {
    const cache = codexModelAccessFor({});
    const anonymous = { ...account, accountUserId: "" };
    cache.recordDenial(anonymous, model, 400, denial);
    expect(cache.get(anonymous, model)).toBe("denied");
    expect(cache.get({ ...anonymous, updatedAt: 2 }, model)).toBe("unknown");
  });

  test("an explicit denial expires promptly, and a confirmed success supersedes it until stale", () => {
    const cache = codexModelAccessFor({});
    const minute = 60_000;
    cache.recordSuccess(account, model, 0);
    expect(cache.recordDenial(account, model, 400, denial, 0)).toBe(true);
    expect(cache.get(account, model, minute)).toBe("denied");
    expect(cache.get(account, model, 30 * minute)).toBe("unknown");
    cache.recordDenial(account, model, 400, denial, 31 * minute);
    cache.recordSuccess(account, model, 32 * minute);
    expect(cache.get(account, model, 33 * minute)).toBe("supported");
    expect(cache.get(account, model, 24 * 60 * minute)).toBe("unknown");
  });

  test.each([
    [400, null],
    [400, { detail: "Bad Request" }],
    [400, { detail: denial.detail.replace(model, `${model}-mini`) }],
    [400, { detail: `Invalid input: ${denial.detail}` }],
    [403, { error: { code: "permission_error" } }],
    [404, { error: { code: "model_not_found" } }],
    [429, denial],
  ] as const)(
    "unrelated failures do not erase access: %i %j",
    (status, payload) => {
      const cache = codexModelAccessFor({});
      cache.recordSuccess(account, model);
      expect(cache.recordDenial(account, model, status, payload)).toBe(false);
      expect(cache.get(account, model)).toBe("supported");
    }
  );
});
