import type { Provider } from "../../db/schema";
import {
  isCodexContinuation,
  isCodexInstructionItem,
  readCodexSessionId,
  transformCodexRequestBody,
} from "../../providers/proxies/codex-proxy";
import type { ProxyOperation } from "../../providers/proxy-endpoints";
import { isObjectRecord, type JsonObject } from "../../utils/object";

type HistoryTip = {
  hash: string;
  id: string;
  accountId: string;
  bound: boolean;
  next?: string;
};

export type ConversationRequest = {
  id: string;
  history: {
    hash: string;
    previous: HistoryTip | null;
    ambiguous: boolean;
  } | null;
  parentId: string | null;
  forkParentId: string | null;
  client: "claude-code" | "opencode" | "codex" | "pi" | "unknown";
  isSubagent: boolean;
  turnHint: "main" | "side" | "match";
  hasTools: boolean;
  systemHash: string | null;
  toolsHash: string;
  firstItemHash: string;
  compactionDigests: string[];
};

const digest = (value: unknown): string =>
  Bun.CryptoHasher.hash("sha256", JSON.stringify(value) ?? "", "hex");

// Pi moves its breakpoint to the newest block and replays plain text as a string.
// https://github.com/earendil-works/pi/blob/31e801b2da2f006fd438de2623228bd31f34134d/packages/ai/src/api/anthropic-messages.ts#L1682-L1707
const claudeMessage = (message: unknown) => {
  if (!isObjectRecord(message)) return message;
  const { content } = message;
  if (typeof content === "string")
    return { ...message, content: [{ type: "text", text: content }] };
  if (!Array.isArray(content)) return message;
  return {
    ...message,
    content: content.map((block: unknown) => {
      if (!isObjectRecord(block) || !("cache_control" in block)) return block;
      const { cache_control: _, ...rest } = block;
      return rest;
    }),
  };
};

const MAX_HISTORIES = 4096;
const tips = new Map<string, HistoryTip | null>();

// Match the longest complete tip, never just a shared tail after compaction.
// https://github.com/router-for-me/CLIProxyAPI/blob/60c4f9a7395c20c140d244740a766158137efbae/sdk/cliproxy/session/lcp.go#L2752-L2767
const matchHistory = (scope: string, items: unknown[], claude: boolean) => {
  let hash = scope;
  let tip: HistoryTip | null | undefined;
  for (const item of items) {
    const prefix = tips.get(hash);
    if (prefix !== undefined) tip = prefix;
    hash = digest([hash, claude ? claudeMessage(item) : item]);
  }
  if (tips.has(hash)) tip = undefined;
  // Reserve one branch while it is in flight. A failed attempt can retry it.
  if (tip && (!tip.next || tip.next === hash)) {
    tip.next = hash;
    return { id: tip.id, history: { hash, previous: tip, ambiguous: false } };
  }
  return {
    id: digest(crypto.randomUUID()),
    history: { hash, previous: null, ambiguous: tip !== undefined },
  };
};

export const rememberHistory = (
  { id, history }: ConversationRequest,
  accountId: string,
  bound: boolean
) => {
  if (!history) return;
  const { hash, previous } = history;
  if (previous) {
    if (tips.get(previous.hash) !== previous) return;
    tips.delete(previous.hash);
  }
  // Two independent requests can have identical histories. Keep the
  // ambiguity until a later turn supplies its own distinct tip.
  const duplicate = tips.has(hash);
  tips.delete(hash);
  tips.set(hash, duplicate ? null : { hash, id, accountId, bound });
  if (tips.size > MAX_HISTORIES) tips.delete(tips.keys().next().value ?? "");
};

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

// Claude Code sends session IDs even when gateway hints are off (the default
// for custom base URLs). Agent IDs also appear on titles and compactions.
// https://code.claude.com/docs/en/llm-gateway-protocol#gateway-hint-headers
const claudeTurnHint = (
  headers: Headers,
  agent: string | null
): ConversationRequest["turnHint"] => {
  if (headers.has("x-claude-code-compaction")) return "side";
  const requestClass = headers.get("x-claude-code-request-class");
  if (requestClass === "main") return "main";
  if (agent && (requestClass === "subagent" || requestClass === "workflow"))
    return "main";
  return requestClass === null ? "match" : "side";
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
  return {
    session:
      metadataSession(body) ??
      text(headers.get("x-session-affinity")) ??
      text(headers.get("x-session-id")),
    client: pi ? "pi" : "unknown",
  };
};

export const readConversationRequest = (
  provider: Provider,
  input: {
    apiKeyId: string;
    model?: string;
    headers: Headers;
    body: unknown;
    operation?: ProxyOperation;
  }
): ConversationRequest | null => {
  const { apiKeyId, model, headers, body } = input;
  if (!isObjectRecord(body)) return null;
  const header = (name: string) => text(headers.get(name));
  const claude = provider === "claude";
  const { session, client } = clientSession(provider, headers, body);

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
    ? !session || parentAgent === agent
      ? null
      : bindingIdForSession(apiKeyId, provider, session, parentAgent)
    : parentSession && parentSession !== session
      ? bindingIdForSession(apiKeyId, provider, parentSession)
      : null;
  const turnHint = claude
    ? claudeTurnHint(headers, agent)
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
  const first = Array.isArray(items)
    ? claude
      ? items[0]
      : items.find((item) => !isCodexInstructionItem(item))
    : items;
  const systemHash = claude
    ? digest(prompt.system)
    : isCodexContinuation(prompt)
      ? null
      : digest(
          Array.isArray(items) ? items.filter(isCodexInstructionItem) : null
        );
  let identity: Pick<ConversationRequest, "id" | "history">;
  if (session) {
    identity = {
      id: bindingIdForSession(apiKeyId, provider, session, agent),
      history: null,
    };
  } else {
    if (!model || !Array.isArray(items) || !first || !systemHash) return null;
    const scope = digest([apiKeyId, provider, model, agent, systemHash]);
    identity = matchHistory(scope, items, claude);
  }
  return {
    ...identity,
    parentId,
    forkParentId:
      agent && header("x-claude-code-agent-type") === "fork" ? parentId : null,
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
    firstItemHash: digest(claude && !session ? claudeMessage(first) : first),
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
