import { expect, test } from "bun:test";

import type { Provider } from "../../src/db/schema";
import { reachableModels } from "../../src/http/proxy-routing";

test.each<
  [
    string,
    Provider[] | null,
    string[] | null,
    ReturnType<typeof reachableModels>,
  ]
>([
  ["no scopes", null, null, { codex: null, claude: null }],
  ["a provider scope", ["claude"], null, { claude: null }],
  ["a public model prefix", null, ["openai/gpt-5.4"], { codex: ["gpt-5.4"] }],
  [
    "an internal model prefix",
    null,
    ["claude/claude-opus-4-7"],
    { claude: ["claude-opus-4-7"] },
  ],
  [
    "a model without a prefix",
    null,
    ["gpt-5.4"],
    { codex: ["gpt-5.4"], claude: ["gpt-5.4"] },
  ],
  [
    "a model under another provider's prefix",
    null,
    ["anthropic/claude-sonnet-4-6", "openai/claude-opus-4-7"],
    { codex: ["claude-opus-4-7"], claude: ["claude-sonnet-4-6"] },
  ],
  ["scopes that exclude each other", ["claude"], ["openai/gpt-5.4"], {}],
])(
  "a key with %s only reaches the models each provider accepts",
  (_case, providerScopes, modelScopes, expected) => {
    expect(reachableModels({ providerScopes, modelScopes })).toEqual(expected);
  }
);
