import { expect, test } from "bun:test";

import type { Provider } from "../../src/db/schema";
import { reachableProviders } from "../../src/http/proxy-routing";

test.each<[string, Provider[] | null, string[] | null, Provider[]]>([
  ["no scopes", null, null, ["codex", "claude"]],
  ["a provider scope", ["claude"], null, ["claude"]],
  ["a public model prefix", null, ["openai/gpt-5.4"], ["codex"]],
  ["an internal model prefix", null, ["claude/claude-opus-4-7"], ["claude"]],
  ["a model without a prefix", null, ["gpt-5.4"], ["codex", "claude"]],
  ["scopes that exclude each other", ["claude"], ["openai/gpt-5.4"], []],
])(
  "a key with %s only reaches providers that accept its models",
  (_case, providerScopes, modelScopes, expected) => {
    expect(reachableProviders({ providerScopes, modelScopes }).sort()).toEqual(
      expected.sort()
    );
  }
);
