import type { ClaudeAccountMetadata } from "../metadata";

import {
  ANTHROPIC_API_BASE_URL,
  CLAUDE_BETA_HEADERS,
  CLAUDE_CACHE_DIAGNOSIS_BETA_HEADER,
  CLAUDE_CLI_USER_AGENT,
  CLAUDE_EXTENDED_CACHE_TTL_BETA_HEADER,
  CLAUDE_STAINLESS_HEADERS,
  CLAUDE_SYSTEM_IDENTITY,
} from "../constants";
import { requireProxyEndpointRoute } from "../proxy-endpoints";
import { compactionDigest } from "../../domain/providers/conversation-request";
import { CLAUDE_SESSION_HEADERS } from "../../usage/prompt-cache";
import {
  readAnthropicUsageFromResponse,
  readAnthropicIterations,
  readAnthropicUsageObject,
  readAnthropicUsageToken,
  type TokenUsage,
} from "../../usage/token-usage";
import { isObjectRecord, type JsonObject, withField } from "../../utils/object";
import {
  type ClaudeToolNames,
  mapClaudeRequestToolNames,
} from "./claude-tool-names";
import { readSseData, replaceSseData } from "./sse-events";
import { createSseRelay } from "./sse-relay";
import {
  isEventStreamResponse,
  passthroughProxyResponse,
  transformJsonResponse,
} from "./response";
import {
  readStreamErrorStatus,
  readUpstreamErrorFields,
} from "./upstream-error";

// Anthropic OAuth rejects these system-prompt markers from third-party clients.
// https://github.com/anomalyco/opencode/blob/d848c9b6a32f408e8b9bf6448b83af05629454d0/packages/opencode/src/session/prompt/anthropic.txt
// https://github.com/anomalyco/opencode/blob/d848c9b6a32f408e8b9bf6448b83af05629454d0/packages/opencode/src/session/system.ts#L32-L72
const sanitizeClaudeSystemText = (text: string): string =>
  text
    .replace(
      /^(\s*)https:\/\/github\.com\/anomalyco\/opencode$/gim,
      "$1https://github.com/anomalyco/project"
    )
    .replace(
      /Here is some useful information about the environment you are running in:/g,
      "Here is useful information about the environment you are running in:"
    )
    .replace(/<directories>\n\s*/gi, "Directories\n")
    // Pi docs phrases that make Anthropic bill OAuth as third-party usage.
    .replace("follow .md cross-references", "follow cross-references")
    .replace("pi packages (docs/packages.md)", "packages (docs/packages.md)");

const isTextBlock = (
  block: unknown
): block is JsonObject & { type: "text"; text: string } =>
  isObjectRecord(block) &&
  block.type === "text" &&
  typeof block.text === "string";

const withClaudeSystemIdentity = (system: unknown): unknown => {
  let blocks = system || [];
  if (typeof blocks === "string") {
    blocks = [{ type: "text", text: blocks }];
  }
  if (!Array.isArray(blocks)) {
    return system;
  }

  const sanitized = blocks.map((block: unknown) =>
    isTextBlock(block)
      ? { ...block, text: sanitizeClaudeSystemText(block.text) }
      : block
  );
  return sanitized.some(
    (block) => isTextBlock(block) && block.text === CLAUDE_SYSTEM_IDENTITY
  )
    ? sanitized
    : [{ type: "text", text: CLAUDE_SYSTEM_IDENTITY }, ...sanitized];
};

const restoreToolUseName = (
  block: unknown,
  toolNames: ClaudeToolNames
): unknown =>
  isObjectRecord(block) &&
  block.type === "tool_use" &&
  typeof block.name === "string"
    ? withField(block, "name", toolNames.get(block.name) ?? block.name)
    : block;

const restoreMessageToolNames = (
  message: unknown,
  toolNames: ClaudeToolNames
): unknown => {
  if (!(isObjectRecord(message) && Array.isArray(message.content))) {
    return message;
  }

  const content: unknown[] = message.content;
  const restored = content.map((block) => restoreToolUseName(block, toolNames));
  return restored.some((block, index) => block !== content[index])
    ? { ...message, content: restored }
    : message;
};

// Only tool_use blocks are renamed: look-alikes inside tool inputs must reach
// the client as sent. Returning the same object when nothing changed lets
// callers forward the upstream bytes.
const transformClaudeResponsePayload = (
  payload: unknown,
  toolNames: ClaudeToolNames
): unknown => {
  if (!isObjectRecord(payload)) {
    return payload;
  }

  switch (payload.type) {
    case "message":
      return restoreMessageToolNames(payload, toolNames);
    case "message_start":
      return withField(
        payload,
        "message",
        restoreMessageToolNames(payload.message, toolNames)
      );
    case "content_block_start":
      return withField(
        payload,
        "content_block",
        restoreToolUseName(payload.content_block, toolNames)
      );
    default:
      return payload;
  }
};

const claudeMessagesUpstreamSuffix = requireProxyEndpointRoute({
  publicProvider: "anthropic",
  endpoint: "messages",
}).upstreamSuffix;

// OAuth requests need ?beta=true on the messages endpoint.
// https://github.com/anomalyco/opencode-anthropic-auth/blob/d5a1ab46ac58c93d0edf5c9eea46f3e72981f1fd/index.mjs#L258-L263
const buildUpstreamUrl = (search: string): string => {
  const upstream = new URL(
    `${claudeMessagesUpstreamSuffix}${search}`,
    ANTHROPIC_API_BASE_URL
  );
  upstream.searchParams.set("beta", "true");
  return upstream.toString();
};

// Text deltas make up almost all of a stream, so they skip JSON parsing.
const CLAUDE_PASSTHROUGH_EVENTS = new Set([
  "content_block_delta",
  "content_block_start",
  "content_block_stop",
  "ping",
]);

const readSseEventName = (chunk: string): string | null => {
  let start = 6;
  if (!chunk.startsWith("event:")) {
    const index = chunk.indexOf("\nevent:");
    if (index === -1) {
      return null;
    }
    start = index + 7;
  }
  const end = chunk.indexOf("\n", start);
  return chunk.slice(start, end === -1 ? undefined : end).trim();
};

const transformSseEventChunk = (
  chunk: string,
  toolNames: ClaudeToolNames,
  observePayload: (payload: unknown) => void,
  inCompaction: boolean
): string => {
  const eventName = readSseEventName(chunk);
  if (
    eventName !== null &&
    CLAUDE_PASSTHROUGH_EVENTS.has(eventName) &&
    !inCompaction &&
    !(eventName === "content_block_start" && chunk.includes('"compaction"')) &&
    !chunk.includes('"tool_use"')
  ) {
    return chunk;
  }

  const payload = readSseData(chunk);
  if (!payload) {
    return chunk;
  }

  try {
    const jsonBody = JSON.parse(payload) as unknown;
    observePayload(jsonBody);
    const transformed = transformClaudeResponsePayload(jsonBody, toolNames);
    return transformed === jsonBody
      ? chunk
      : replaceSseData(chunk, JSON.stringify(transformed));
  } catch {
    return chunk;
  }
};

const maybeTransformClaudeStreamResponse = (
  response: Response,
  toolNames: ClaudeToolNames,
  onTokenUsage?: ((usage: TokenUsage) => void) | null,
  onStreamEnd?: ((statusCode: number) => void) | null,
  providerAccountId?: string
): Response => {
  let endStatus: number | null = response.ok ? null : response.status;

  const streamUsage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let sawStreamUsage = false;

  return createSseRelay({
    response,
    provider: "claude",
    providerAccountId,
    transport: "sse_transform",
    streamFailedEvent: "claude_sse_stream_failed",
    onTokenUsage,
    onStreamEnd,
    createProtocol: ({ log }) => {
      let started = false;
      let compactionIndex: number | null = null;
      let digest: string | null = null;
      const observePayload = (payload: unknown): void => {
        if (!isObjectRecord(payload)) {
          return;
        }

        if (payload.type === "message_start") {
          started = true;
          compactionIndex = null;
          digest = null;
          const message = isObjectRecord(payload.message)
            ? payload.message
            : null;
          const usage = readAnthropicUsageObject(message?.usage);
          if (!usage) {
            return;
          }

          sawStreamUsage = true;
          Object.assign(streamUsage, usage);
          return;
        }

        if (payload.type === "content_block_start") {
          const block = payload.content_block;
          if (
            started &&
            endStatus === null &&
            isObjectRecord(block) &&
            block.type === "compaction" &&
            typeof payload.index === "number" &&
            Number.isSafeInteger(payload.index) &&
            payload.index >= 0
          ) {
            compactionIndex = payload.index;
            digest = compactionDigest(block);
          }
          return;
        }

        if (compactionIndex !== null && payload.index === compactionIndex) {
          if (payload.type === "content_block_delta") {
            // The delta replaces the summary; null means compaction failed.
            // https://unpkg.com/@anthropic-ai/sdk@0.128.0/src/lib/BetaMessageStream.ts
            const delta = payload.delta;
            if (isObjectRecord(delta) && delta.type === "compaction_delta") {
              digest = compactionDigest({
                type: "compaction",
                content: delta.content,
              });
            }
          } else if (payload.type === "content_block_stop") {
            compactionIndex = null;
          }
        }

        if (payload.type === "message_delta") {
          const usage = isObjectRecord(payload.usage) ? payload.usage : null;
          if (!usage) {
            return;
          }

          sawStreamUsage = true;
          streamUsage.inputTokens = readAnthropicUsageToken(
            usage,
            "input_tokens",
            streamUsage.inputTokens
          );
          streamUsage.outputTokens = readAnthropicUsageToken(
            usage,
            "output_tokens",
            streamUsage.outputTokens
          );
          streamUsage.cacheReadTokens = readAnthropicUsageToken(
            usage,
            "cache_read_input_tokens",
            streamUsage.cacheReadTokens
          );
          streamUsage.cacheWriteTokens = readAnthropicUsageToken(
            usage,
            "cache_creation_input_tokens",
            streamUsage.cacheWriteTokens
          );
          Object.assign(streamUsage, readAnthropicIterations(usage));
          return;
        }

        if (payload.type === "message_stop") {
          if (compactionIndex !== null || !streamUsage.compacted) digest = null;
          compactionIndex = null;
          endStatus ??= 200;
          return;
        }

        if (payload.type === "error") {
          digest = null;
          endStatus ??= readStreamErrorStatus(payload);
          if (response.ok) {
            log("claude_sse_error_event", {
              status: readStreamErrorStatus(payload),
              ...readUpstreamErrorFields(payload),
            });
          }
        }
      };

      return {
        transformEvent: (event) =>
          transformSseEventChunk(
            event,
            toolNames,
            observePayload,
            compactionIndex !== null
          ),
        getUsage: () => (sawStreamUsage ? { ...streamUsage } : null),
        getEndStatus: () => endStatus,
        onEof(rest): void {
          if (endStatus === 200 && digest && !rest.trim()) {
            streamUsage.compactionDigest = digest;
          }
          // OpenCode treats an EOF without message_stop as an interrupted stream.
          if (endStatus === null) {
            log("claude_sse_missing_message_stop", {
              truncatedEvent: rest.trim().length > 0,
            });
          }
        },
      };
    },
  });
};

const transformClaudeResponse = async (
  response: Response,
  toolNames: ClaudeToolNames,
  onTokenUsage?: ((usage: TokenUsage) => void) | null,
  onStreamEnd?: ((statusCode: number) => void) | null,
  providerAccountId?: string
): Promise<Response> => {
  if (isEventStreamResponse(response)) {
    return maybeTransformClaudeStreamResponse(
      response,
      toolNames,
      onTokenUsage,
      onStreamEnd,
      providerAccountId
    );
  }
  const contentType = response.headers.get("content-type")?.toLowerCase();
  if (!response.body || !contentType?.includes("application/json")) {
    return passthroughProxyResponse(response);
  }
  return transformJsonResponse({
    response,
    readUsage: (payload) => {
      const usage = readAnthropicUsageFromResponse(payload);
      if (
        response.ok &&
        usage?.compacted &&
        isObjectRecord(payload) &&
        payload.type === "message" &&
        Array.isArray(payload.content)
      ) {
        for (let i = payload.content.length - 1; i >= 0; i--) {
          const block: unknown = payload.content[i];
          if (!isObjectRecord(block) || block.type !== "compaction") continue;
          const digest = compactionDigest(block);
          if (digest) usage.compactionDigest = digest;
          break;
        }
      }
      return usage;
    },
    transformPayload: (payload) =>
      transformClaudeResponsePayload(payload, toolNames),
    onTokenUsage,
  });
};

// Every breakpoint gets the 1h TTL, so no 1h entry can follow a 5m one.
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching#1-hour-cache-duration
const withLongCacheTtl = (
  value: unknown,
  cache: { found: boolean }
): unknown => {
  if (Array.isArray(value)) {
    let items: unknown[] | null = null;
    for (let index = 0; index < value.length; index++) {
      const upgraded = withLongCacheTtl(value[index], cache);
      if (upgraded !== value[index]) {
        items ??= [...value];
        items[index] = upgraded;
      }
    }
    return items ?? value;
  }
  if (!isObjectRecord(value)) {
    return value;
  }

  const result = Array.isArray(value.content)
    ? withField(value, "content", withLongCacheTtl(value.content, cache))
    : value;
  const control = value.cache_control;
  if (!isObjectRecord(control)) {
    return result;
  }
  cache.found = true;
  return control.type === "ephemeral" && control.ttl !== "1h"
    ? withField(result, "cache_control", { ...control, ttl: "1h" })
    : result;
};

const mergeBetaHeaders = (headers: Headers, required: readonly string[]) => {
  const incoming = (headers.get("anthropic-beta") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return [...new Set([...required, ...incoming])].join(",");
};

const readClaudeBetas = (model: unknown, cacheFound: boolean): string[] => {
  const undated = typeof model === "string" ? model.replace(/-\d{8}$/, "") : "";
  return [
    ...CLAUDE_BETA_HEADERS.filter((entry) => entry.when?.(undated) ?? true).map(
      (entry) => entry.beta
    ),
    ...(cacheFound ? [CLAUDE_EXTENDED_CACHE_TTL_BETA_HEADER] : []),
    CLAUDE_CACHE_DIAGNOSIS_BETA_HEADER,
  ];
};

const readClaudeSessionHeader = (headers: Headers): string | undefined =>
  CLAUDE_SESSION_HEADERS.map((name) => headers.get(name)?.trim()).find(Boolean);

const sha256Hex = (value: string): string =>
  new Bun.CryptoHasher("sha256").update(value).digest("hex");

// Shaped like the random v4 UUIDs Claude Code sends as session IDs.
const hashUuid = (value: string): string => {
  const hex = sha256Hex(value);
  const variant = "89ab".charAt(Number.parseInt(hex.charAt(16), 16) % 4);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const readMessageContent = (message: unknown): unknown[] => {
  if (!isObjectRecord(message)) {
    return [];
  }
  if (typeof message.content === "string") {
    return [{ type: "text", text: message.content }];
  }
  return Array.isArray(message.content) ? message.content : [];
};

const readMessageText = (message: unknown): string =>
  readMessageContent(message)
    .filter(isTextBlock)
    .map((block) => block.text)
    .join("\n");

const isUserPrompt = (message: unknown): boolean =>
  isObjectRecord(message) &&
  message.role === "user" &&
  readMessageContent(message).some(
    (block) => !(isObjectRecord(block) && block.type === "tool_result")
  );

const HEADERLESS_SESSION_IDLE_MS = 60 * 60_000;
const MAX_REMEMBERED_IDS = 5000;
const headerlessSessions = new Map<string, { id: string; at: number }>();
const promptIds = new Map<string, string>();

// Re-adding each entry keeps the map in last-use order, oldest first.
const remember = <T>(map: Map<string, T>, key: string, value: T): void => {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_REMEMBERED_IDS) {
    map.delete(map.keys().next().value ?? "");
  }
};

// Claude Code keeps one session ID while it runs. A client that sends no
// session header gets one per API key and account until it idles for an hour,
// so compaction keeps it, and concurrent conversations share it.
const readHeaderlessSessionId = (sessionKey: string): string => {
  const now = Date.now();
  for (const [key, session] of headerlessSessions) {
    if (now - session.at < HEADERLESS_SESSION_IDLE_MS) {
      break;
    }
    headerlessSessions.delete(key);
  }
  const id = headerlessSessions.get(sessionKey)?.id ?? crypto.randomUUID();
  remember(headerlessSessions, sessionKey, { id, at: now });
  return id;
};

// Claude Code draws a random prompt ID for each user prompt and keeps it for
// the tool calls that answer it. A request ending in a prompt draws a new one;
// later requests find it by the conversation's text up to that prompt.
const readPromptId = (sessionId: string, messages: unknown[]): string => {
  let promptEnd = messages.length;
  while (promptEnd > 0 && !isUserPrompt(messages[promptEnd - 1])) {
    promptEnd -= 1;
  }
  const key = sha256Hex(
    JSON.stringify([
      sessionId,
      ...messages
        .slice(0, promptEnd)
        .map((message) => [
          isObjectRecord(message) ? message.role : null,
          readMessageText(message),
        ]),
    ])
  );
  const known = promptIds.get(key);
  const id = known && promptEnd < messages.length ? known : crypto.randomUUID();
  remember(promptIds, key, id);
  return id;
};

// Claude Code lists the tools the session has called, as {name} objects, in
// x-claude-code-sandy-plover, up to 64 of them.
const readToolsUsedHeader = (payload: unknown): string => {
  const names = new Set<string>();
  const messages =
    isObjectRecord(payload) && Array.isArray(payload.messages)
      ? payload.messages
      : [];
  for (const message of messages) {
    for (const block of readMessageContent(message)) {
      if (
        isObjectRecord(block) &&
        block.type === "tool_use" &&
        typeof block.name === "string"
      ) {
        names.add(block.name);
      }
    }
  }
  return JSON.stringify(
    Array.from(names)
      .slice(0, 64)
      .map((name) => ({ name }))
  );
};

const STAINLESS_OS_NAMES: Record<string, string> = {
  darwin: "MacOS",
  linux: "Linux",
  win32: "Windows",
};

type ClaudeProxyPreparationInput = {
  requestUrl: URL;
  headers: Headers;
  bodyText: string;
  bodyJson: unknown;
  accessToken: string;
  apiKeyId?: string;
  providerAccountId?: string;
  metadata: ClaudeAccountMetadata | null;
  onTokenUsage?: ((usage: TokenUsage) => void) | null;
  // Called once when an SSE response ends, with the status to record for it.
  onStreamEnd?: ((statusCode: number) => void) | null;
};

type ClaudeProxyPreparationResult = {
  upstreamUrl: string;
  bodyText: string;
  transformResponse(response: Response): Promise<Response>;
};

export const prepareClaudeProxyRequest = (
  input: ClaudeProxyPreparationInput
): ClaudeProxyPreparationResult => {
  const incoming = new Headers(input.headers);
  const messages =
    isObjectRecord(input.bodyJson) && Array.isArray(input.bodyJson.messages)
      ? input.bodyJson.messages
      : [];
  // Sessions and devices are per API key and account, so neither is shared
  // between keys or accounts.
  const sessionKey = `${input.apiKeyId ?? ""}:${input.providerAccountId ?? ""}`;
  const clientSession = readClaudeSessionHeader(incoming);
  const sessionId = clientSession
    ? hashUuid(`${sessionKey}:session:${clientSession}`)
    : readHeaderlessSessionId(sessionKey);
  const { payload, toolNames } = mapClaudeRequestToolNames(input.bodyJson);
  let transformedPayload = isObjectRecord(payload)
    ? {
        ...payload,
        system: withClaudeSystemIdentity(payload.system),
        metadata: {
          user_id: JSON.stringify({
            device_id: sha256Hex(`device:${sessionKey}`),
            account_uuid: input.metadata?.accountUuid ?? "",
            session_id: sessionId,
            cc_entrypoint: "cli",
          }),
        },
      }
    : payload;
  const cache = { found: false };
  if (isObjectRecord(transformedPayload)) {
    let upgraded = transformedPayload;
    for (const key of ["tools", "system", "messages"] as const) {
      upgraded = withField(
        upgraded,
        key,
        withLongCacheTtl(upgraded[key], cache)
      );
    }
    transformedPayload = withLongCacheTtl(upgraded, cache);
  }
  const bodyText =
    transformedPayload !== input.bodyJson
      ? JSON.stringify(transformedPayload)
      : input.bodyText;

  // Upstream gets exactly the headers interactive Claude Code sends to
  // api.anthropic.com, so client and SDK labels never pass through.
  for (const name of Array.from(input.headers.keys())) {
    input.headers.delete(name);
  }
  // Claude Code's SDK uses JSON Accept even for SSE responses.
  // https://unpkg.com/@anthropic-ai/sdk@0.128.0/src/client.ts
  input.headers.set("accept", "application/json");
  input.headers.set(
    "anthropic-beta",
    mergeBetaHeaders(
      incoming,
      readClaudeBetas(
        isObjectRecord(input.bodyJson) ? input.bodyJson.model : null,
        cache.found
      )
    )
  );
  input.headers.set("anthropic-dangerous-direct-browser-access", "true");
  input.headers.set("anthropic-version", "2023-06-01");
  input.headers.set("authorization", `Bearer ${input.accessToken}`);
  input.headers.set("content-type", "application/json");
  input.headers.set("user-agent", CLAUDE_CLI_USER_AGENT);
  input.headers.set("x-app", "cli");
  input.headers.set("x-claude-1p-request-class", "main");
  input.headers.set(
    "x-claude-code-prompt-id",
    readPromptId(sessionId, messages)
  );
  input.headers.set("x-claude-code-request-class", "main");
  input.headers.set(
    "x-claude-code-sandy-plover",
    readToolsUsedHeader(transformedPayload)
  );
  input.headers.set("x-claude-code-session-id", sessionId);
  input.headers.set("x-client-request-id", crypto.randomUUID());
  input.headers.set("x-stainless-arch", process.arch);
  input.headers.set(
    "x-stainless-os",
    STAINLESS_OS_NAMES[process.platform] ?? `Other:${process.platform}`
  );
  for (const [name, value] of Object.entries(CLAUDE_STAINLESS_HEADERS)) {
    input.headers.set(name, value);
  }

  return {
    upstreamUrl: buildUpstreamUrl(input.requestUrl.search),
    bodyText,
    transformResponse: (response: Response): Promise<Response> =>
      transformClaudeResponse(
        response,
        toolNames,
        input.onTokenUsage,
        input.onStreamEnd,
        input.providerAccountId
      ),
  };
};
