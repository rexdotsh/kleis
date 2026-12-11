import type { Provider } from "../../db/schema";
import {
  isCodexContinuation,
  isCodexInstructionItem,
  readCodexSessionId,
  transformCodexRequestBody,
} from "../../providers/proxies/codex-proxy";
import type { ProxyOperation } from "../../providers/proxy-endpoints";
import { isObjectRecord, type JsonObject } from "../../utils/object";

export type ConversationRequest = {
  id: string;
  parentId: string | null;
  forkParentId: string | null;
  agentHash: string | null;
  client: "claude-code" | "opencode" | "codex" | "pi" | "unknown";
  isSubagent: boolean;
  turnHint: "main" | "side" | "match";
  hasTools: boolean;
  systemHash: string | null;
  toolsHash: string;
  firstItemHash: string;
  contextCompacted: boolean;
  compactionDigests: string[];
};

const digest = (value: unknown): string =>
  Bun.CryptoHasher.hash("sha256", JSON.stringify(value) ?? "", "hex");

export const bindingIdForSession = (
  apiKeyId: string,
  provider: Provider,
  session: string,
  agent: string | null = null
): string =>
  digest([apiKeyId, provider, session.trim(), agent?.trim() || null]);

const text = (value: unknown): string | null =>
  (typeof value === "string" && value.trim()) || null;

const metadataSession = (body: JsonObject): string | null => {
  const user = isObjectRecord(body.metadata) && text(body.metadata.user_id);
  if (!user) return null;
  if (!user.startsWith("{")) {
    return (
      /^user_[^_\s]+_account_[^_\s]*_session_([\w-]+)$/.exec(user)?.[1] ?? null
    );
  }
  try {
    const parsed: unknown = JSON.parse(user);
    return isObjectRecord(parsed) ? text(parsed.session_id) : null;
  } catch {
    return null;
  }
};

// A replayed block may have a different cache_control or field order.
export const compactionDigest = (block: unknown): string | null =>
  isObjectRecord(block) && block.type === "compaction" && text(block.content)
    ? digest(block.content)
    : null;

const incomingCompactions = (messages: unknown): string[] => {
  const digests: string[] = [];
  if (!Array.isArray(messages)) return digests;
  for (const message of messages) {
    if (
      !isObjectRecord(message) ||
      message.role !== "assistant" ||
      !Array.isArray(message.content)
    )
      continue;
    for (const block of message.content) {
      const hash = compactionDigest(block);
      if (hash) digests.push(hash);
    }
  }
  return digests;
};

// Claude Code also keeps the agent ID on titles and compaction requests.
// https://code.claude.com/docs/en/llm-gateway-protocol#gateway-hint-headers
const claudeTurnHint = (
  headers: Headers,
  agent: string | null,
  client: ConversationRequest["client"]
): ConversationRequest["turnHint"] => {
  if (headers.has("x-claude-code-compaction")) return "side";
  const requestClass = headers.get("x-claude-code-request-class");
  if (requestClass === "main") return "main";
  if (agent && (requestClass === "subagent" || requestClass === "workflow"))
    return "main";
  if (requestClass !== null || client === "claude-code") return "side";
  return "match";
};

const clientSession = (
  provider: Provider,
  headers: Headers,
  body: JsonObject
): { session: string | null; client: ConversationRequest["client"] } => {
  if (provider === "claude") {
    const session = text(headers.get("x-claude-code-session-id"));
    if (session) return { session, client: "claude-code" };
  }
  const openCode = text(headers.get("x-opencode-session-id"));
  if (openCode) return { session: openCode, client: "opencode" };
  const pi = /^pi\//i.test(headers.get("user-agent") ?? "");
  if (provider === "codex") {
    return {
      session: readCodexSessionId(body, headers),
      client: pi ? "pi" : "codex",
    };
  }
  const metadata = metadataSession(body);
  if (metadata) return { session: metadata, client: "claude-code" };
  return {
    session:
      text(headers.get("x-session-affinity")) ??
      text(headers.get("x-session-id")),
    client: pi ? "pi" : "unknown",
  };
};

export const readConversationRequest = (
  provider: Provider,
  input: {
    apiKeyId: string;
    headers: Headers;
    body: unknown;
    operation?: ProxyOperation;
  }
): ConversationRequest | null => {
  const { apiKeyId, headers, body } = input;
  if (!isObjectRecord(body)) return null;
  const header = (name: string) => text(headers.get(name));
  const claude = provider === "claude";
  const { session, client } = clientSession(provider, headers, body);
  if (!session) return null;

  const agent = claude
    ? (header("x-claude-code-agent-id") ??
      text(body.agent_id) ??
      text(body.subagent_id))
    : null;
  const parentSession =
    header("x-opencode-parent-session-id") ??
    header("x-parent-session-id") ??
    header("x-codex-parent-thread-id") ??
    (client === "opencode" ? header("x-session-affinity") : null);
  const parentAgent = agent && header("x-claude-code-parent-agent-id");
  const parentId = agent
    ? parentAgent === agent
      ? null
      : bindingIdForSession(apiKeyId, provider, session, parentAgent)
    : parentSession && parentSession !== session
      ? bindingIdForSession(apiKeyId, provider, parentSession)
      : null;
  const turnHint = claude
    ? claudeTurnHint(headers, agent, client)
    : input.operation === "compact"
      ? "side"
      : "match";

  // Codex promotes instructions to developer messages. Match the prefix that
  // actually reaches the cache, but keep the client's own session for routing.
  const prompt = claude
    ? body
    : transformCodexRequestBody(body, input.operation);
  if (!prompt) return null;
  const items = claude ? prompt.messages : prompt.input;
  const systemHash = claude
    ? digest(prompt.system)
    : isCodexContinuation(prompt)
      ? null
      : digest(
          Array.isArray(items) ? items.filter(isCodexInstructionItem) : null
        );
  return {
    id: bindingIdForSession(apiKeyId, provider, session, agent),
    parentId,
    forkParentId:
      agent && header("x-claude-code-agent-type") === "fork" ? parentId : null,
    agentHash: agent && digest([apiKeyId, provider, agent]),
    client,
    isSubagent: Boolean(
      agent ||
      parentId ||
      headers.has("x-opencode-parent-session-id") ||
      headers.has("x-parent-session-id") ||
      headers.has("x-claude-code-agent-id") ||
      headers.has("x-codex-parent-thread-id") ||
      headers.has("x-openai-subagent") ||
      headers.has("x-claude-code-parent-agent-id")
    ),
    turnHint,
    hasTools: Array.isArray(prompt.tools) && prompt.tools.length > 0,
    systemHash,
    toolsHash: digest(prompt.tools),
    firstItemHash: digest(
      Array.isArray(items)
        ? claude
          ? items[0]
          : items.find((item) => !isCodexInstructionItem(item))
        : items
    ),
    contextCompacted:
      turnHint === "main" &&
      ["auto", "manual", "reactive"].includes(
        headers.get("x-claude-code-context-compacted") ?? ""
      ),
    compactionDigests: claude ? incomingCompactions(items) : [],
  };
};

type MainFingerprint = {
  mainSystemHash: string | null;
  mainToolsHash: string | null;
};

// A changed tool-bearing prefix can teach us the next main fingerprint, but
// cannot spend an idle or compaction opportunity on this request.
export const classifyTurn = (
  request: ConversationRequest,
  binding: MainFingerprint | null
): "main" | "seed" | "side" => {
  if (request.turnHint !== "match") return request.turnHint;
  if (!request.hasTools || !request.systemHash) return "side";
  return binding?.mainSystemHash === request.systemHash &&
    binding.mainToolsHash === request.toolsHash
    ? "main"
    : "seed";
};

export const mainFingerprint = (
  request: ConversationRequest,
  contextTokens: number
) =>
  request.turnHint !== "side" &&
  request.hasTools &&
  request.systemHash &&
  contextTokens >= 4096
    ? { mainSystemHash: request.systemHash, mainToolsHash: request.toolsHash }
    : null;
