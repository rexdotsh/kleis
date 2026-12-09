// https://github.com/anomalyco/opencode/blob/d848c9b6a32f408e8b9bf6448b83af05629454d0/packages/opencode/src/plugin/codex.ts#L475-L477
// https://github.com/badlogic/pi-mono/blob/5c0ec26c28c918c5301f218e8c13fcc540d8e3a4/packages/ai/src/providers/openai-codex-responses.ts#L844-L847
export const CODEX_ACCOUNT_ID_HEADER = "ChatGPT-Account-Id";
export const CODEX_BETA_FEATURES_HEADER = "x-codex-beta-features";
export const CODEX_BETA_FEATURES = "remote_compaction_v2";
export const CODEX_RESPONSE_ENDPOINT =
  "https://chatgpt.com/backend-api/codex/responses";
export const CODEX_COMPACTION_ENDPOINT = `${CODEX_RESPONSE_ENDPOINT}/compact`;
export const CODEX_WEBSOCKET_BETA_HEADER = "responses_websockets=2026-02-06";
// https://github.com/anomalyco/opencode/blob/a6b15d33daf6ab7d35569f6d711fdb630b9f04e7/packages/core/src/plugin/provider/openai.ts#L277
export const CODEX_ORIGINATOR = "opencode";
// OpenCode v2.3.0: https://github.com/anomalyco/opencode/blob/a6b15d33daf6ab7d35569f6d711fdb630b9f04e7/packages/core/src/session/model-request.ts#L330
export const CODEX_USER_AGENT = "opencode/latest/2.3.0/cli";

export const ANTHROPIC_API_BASE_URL = "https://api.anthropic.com";
// https://github.com/anomalyco/opencode/blob/d848c9b6a32f408e8b9bf6448b83af05629454d0/packages/opencode/src/provider/provider.ts#L124-L127
// https://github.com/badlogic/pi-mono/blob/5c0ec26c28c918c5301f218e8c13fcc540d8e3a4/packages/ai/src/providers/anthropic.ts#L536
const CLAUDE_CODE_BETA_HEADER = "claude-code-20250219";
export const CLAUDE_OAUTH_BETA_HEADER = "oauth-2025-04-20";
// From Claude Code 2.1.337's model table and the rules it applies to it, by
// model ID without a date. It sends effort and tool changes for models missing
// from the table, and per-turn control only for the ones listed.
const CLAUDE_MODELS_WITHOUT_EFFORT = new Set([
  "claude-haiku-4-5",
  "claude-opus-4",
  "claude-opus-4-0",
  "claude-opus-4-1",
  "claude-sonnet-4",
  "claude-sonnet-4-0",
  "claude-sonnet-4-5",
]);
const CLAUDE_MODELS_WITHOUT_TOOL_CHANGES = new Set([
  ...CLAUDE_MODELS_WITHOUT_EFFORT,
  "claude-opus-4-5",
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-sonnet-4-6",
  "claude-sonnet-5",
]);
const CLAUDE_MODELS_WITH_PER_TURN_CONTROL = new Set([
  "claude-fable-5-1",
  "claude-fable-5-2",
  "claude-haiku-5-5",
  "claude-mythos-5-2",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
]);
export const CLAUDE_CODE_MODEL_IDS: ReadonlySet<string> = new Set([
  ...CLAUDE_MODELS_WITHOUT_TOOL_CHANGES,
  ...CLAUDE_MODELS_WITH_PER_TURN_CONTROL,
]);
const isClaude4OrLater = (model: string) => !model.startsWith("claude-3-");
// Claude Code 2.1.337's main-thread betas in its order, with the models it
// sends each for. It moves claude-code after prompt-caching-scope on haiku.
// Betas that change thinking output or tool permissions are left out:
// thinking-binding-controls, thinking-display-updates, afk-mode and
// dangerous-tool-use.
export const CLAUDE_BETA_HEADERS: ReadonlyArray<{
  beta: string;
  when?: (model: string) => boolean;
}> = [
  { beta: CLAUDE_CODE_BETA_HEADER, when: (model) => !model.includes("haiku") },
  { beta: CLAUDE_OAUTH_BETA_HEADER },
  { beta: "interleaved-thinking-2025-05-14", when: isClaude4OrLater },
  { beta: "context-management-2025-06-27", when: isClaude4OrLater },
  { beta: "prompt-caching-scope-2026-01-05" },
  { beta: CLAUDE_CODE_BETA_HEADER, when: (model) => model.includes("haiku") },
  {
    beta: "per-turn-control-2026-07-01",
    when: (model) => CLAUDE_MODELS_WITH_PER_TURN_CONTROL.has(model),
  },
  {
    beta: "mid-conversation-tool-changes-2026-07-01",
    when: (model) =>
      isClaude4OrLater(model) && !CLAUDE_MODELS_WITHOUT_TOOL_CHANGES.has(model),
  },
  { beta: "tool-provenance-2026-10-26" },
  { beta: "thinking-token-count-2026-05-13", when: isClaude4OrLater },
  { beta: "advanced-tool-use-2025-11-20" },
  {
    beta: "effort-2025-11-24",
    when: (model) =>
      isClaude4OrLater(model) && !CLAUDE_MODELS_WITHOUT_EFFORT.has(model),
  },
];
// Claude Code sends it with every 1h cache_control.
export const CLAUDE_EXTENDED_CACHE_TTL_BETA_HEADER =
  "extended-cache-ttl-2025-04-11";
export const CLAUDE_CACHE_DIAGNOSIS_BETA_HEADER = "cache-diagnosis-2026-04-07";
const CLAUDE_CODE_VERSION = "2.1.337";
export const CLAUDE_CLI_USER_AGENT = `claude-cli/${CLAUDE_CODE_VERSION} (external, cli)`;
// The Anthropic SDK build and Bun runtime bundled in Claude Code 2.1.337.
export const CLAUDE_STAINLESS_HEADERS = {
  "x-stainless-lang": "js",
  "x-stainless-package-version": "0.128.0",
  "x-stainless-runtime": "node",
  "x-stainless-runtime-version": "v26.12.1",
  "x-stainless-retry-count": "0",
  "x-stainless-timeout": "600",
} as const;
// https://github.com/badlogic/pi-mono/blob/5c0ec26c28c918c5301f218e8c13fcc540d8e3a4/packages/ai/src/providers/anthropic.ts#L581-L586
export const CLAUDE_SYSTEM_IDENTITY =
  "You are Claude Code, Anthropic's official CLI for Claude.";
// https://github.com/anomalyco/opencode-anthropic-auth/blob/d5a1ab46ac58c93d0edf5c9eea46f3e72981f1fd/index.mjs#L192
export const CLAUDE_TOOL_PREFIX = "mcp_";
