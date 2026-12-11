import WebSocket from "ws";

import {
  CODEX_ACCOUNT_ID_HEADER,
  CODEX_BETA_FEATURES,
  CODEX_BETA_FEATURES_HEADER,
  CODEX_RESPONSE_ENDPOINT,
  CODEX_WEBSOCKET_BETA_HEADER,
} from "../constants";
import {
  type CodexLiveLimits,
  readCodexLiveLimitsEvent,
} from "../account-tracking/live-limits";
import {
  applyCodexSessionHeaders,
  mergeHeaderValue,
  namespaceCodexKey,
  readCodexSessionId,
} from "./codex-proxy";
import { readOpenAiResponsesUsageFromSseEvent } from "../../usage/token-usage";
import type { TokenUsage } from "../../usage/token-usage";
import { logError, logWarn } from "../../utils/log";
import { isObjectRecord, readBooleanField } from "../../utils/object";
import { createSseKeepAlive, createSseResponseHeaders } from "./sse-keepalive";
import {
  normalizeOpenAiResponsesEvent,
  readOpenAiResponsesEventShapeIssue,
} from "./openai-responses-event";
import { createCodexStreamDiagnostics } from "./codex-stream-diagnostics";
import {
  readStreamErrorStatus,
  readUpstreamErrorFields,
} from "./upstream-error";
import { readOpenAiResponseStatus } from "./openai-event-types";
import {
  extractWebSocketCloseError,
  extractWebSocketError,
  readWebSocketCloseCode,
  webSocketErrorLogFields,
} from "./codex-websocket-errors";

const SESSION_SOCKET_TTL_MS = 5 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 15_000;
const RESPONSE_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_SOCKET_AGE_MS = 55 * 60 * 1000;
const CONNECTION_LIMIT_RETRIES = 5;
const STREAM_FAILURE_RETRIES = 5;
const MAX_TRACKED_FAILURE_SESSIONS = 1000;
const CONNECTION_LIMIT_REACHED_CODE = "websocket_connection_limit_reached";
const MAX_RELAY_QUEUE_FRAMES = 8192;
const MAX_RELAY_QUEUE_BYTES = 4 * 1024 * 1024;
const textEncoder = new TextEncoder();

type WebSocketEventType = "open" | "message" | "error" | "close";
type WebSocketListener = (event: unknown) => void;

type WebSocketLike = {
  readonly readyState?: number;
  close(code?: number, reason?: string): void;
  terminate?: () => void;
  send(data: string, callback?: (error?: Error) => void): void;
  addEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
  removeEventListener(
    type: WebSocketEventType,
    listener: WebSocketListener
  ): void;
};

type WebSocketConstructor = new (
  url: string,
  options?: { headers?: Record<string, string> }
) => WebSocketLike;

let webSocketConstructorOverride: WebSocketConstructor | null = null;

export const setCodexWebSocketConstructorForTests = (
  webSocketConstructor: WebSocketConstructor | null
): void => {
  webSocketConstructorOverride = webSocketConstructor;
};

type CodexWebSocketInput = {
  headers: Headers;
  bodyJson: Record<string, unknown> | null;
  accountKey: string;
  providerAccountId?: string;
  sessionId?: string | null;
  upstreamSessionId?: string | null;
  onTokenUsage?: ((usage: TokenUsage) => void) | null;
  onStreamEnd?: ((statusCode: number) => void) | null;
  onLiveLimits?: ((limits: CodexLiveLimits | null) => void) | null;
  signal?: AbortSignal;
};

type ContinuationState = {
  lastRequestBody: Record<string, unknown>;
  lastResponseId: string;
  lastResponseItems: unknown[];
};

type CachedSocket = {
  socket: WebSocketLike;
  credentialHash: string;
  connectedAt: number;
  busy: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  continuation: ContinuationState | null;
  skipNextContinuationStore: boolean;
};

const socketCache = new Map<string, CachedSocket>();
const fallbackSocketKeys = new Map<string, ReturnType<typeof setTimeout>>();
const streamFailureCounts = new Map<string, number>();
const pendingSocketKeys = new Set<string>();
const suppressContinuationStoreKeys = new Set<string>();

const resolveCodexWebSocketUrl = (): string => {
  const url = new URL(CODEX_RESPONSE_ENDPOINT);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  return url.toString();
};

const readString = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  return trimmed || null;
};

const isCompactionRequest = (
  body: Record<string, unknown>,
  headers: Headers
): boolean => {
  const clientMetadata = isObjectRecord(body.client_metadata)
    ? body.client_metadata
    : null;
  const rawMetadata =
    readString(clientMetadata?.["x-codex-turn-metadata"]) ??
    readString(headers.get("x-codex-turn-metadata"));
  if (!rawMetadata) {
    return false;
  }

  try {
    const metadata = JSON.parse(rawMetadata) as unknown;
    return (
      isObjectRecord(metadata) &&
      readString(metadata.request_kind)?.toLowerCase() === "compaction"
    );
  } catch {
    return false;
  }
};

const ignoreSocketError = (): void => {};

const isSocketOpen = (socket: WebSocketLike): boolean =>
  socket.readyState === undefined || socket.readyState === 1;

const isSocketFresh = (cached: CachedSocket): boolean =>
  Date.now() - cached.connectedAt < MAX_SOCKET_AGE_MS;

const closeSocket = (socket: WebSocketLike): void => {
  try {
    socket.close(1000, "done");
  } catch {
    // Ignore close failures from already-closed sockets.
  }
};

const terminateSocket = (socket: WebSocketLike): void => {
  try {
    if (socket.terminate) {
      socket.terminate();
      return;
    }
    socket.close(1001, "invalid");
  } catch {
    // Ignore termination failures from already-closed sockets.
  }
};

const clearSessionFallback = (key: string): void => {
  const timer = fallbackSocketKeys.get(key);
  if (timer) {
    clearTimeout(timer);
  }
  fallbackSocketKeys.delete(key);
};

const markSessionFallback = (key: string | null): void => {
  if (!key) {
    return;
  }
  clearSessionFallback(key);
  const timer = setTimeout(() => {
    fallbackSocketKeys.delete(key);
    streamFailureCounts.delete(key);
  }, SESSION_SOCKET_TTL_MS);
  fallbackSocketKeys.set(key, timer);
};

const clearSessionStreamFailures = (key: string | null): void => {
  if (!key) {
    return;
  }
  streamFailureCounts.delete(key);
};

const recordSessionStreamFailure = (key: string | null): number => {
  if (!key) {
    return 0;
  }

  if (
    !streamFailureCounts.has(key) &&
    streamFailureCounts.size >= MAX_TRACKED_FAILURE_SESSIONS
  ) {
    const oldestKey = streamFailureCounts.keys().next().value;
    if (typeof oldestKey === "string") {
      streamFailureCounts.delete(oldestKey);
    }
  }
  const failures = (streamFailureCounts.get(key) ?? 0) + 1;
  streamFailureCounts.set(key, failures);
  if (failures > STREAM_FAILURE_RETRIES) {
    markSessionFallback(key);
  }
  return failures;
};

const scheduleExpiry = (key: string, cached: CachedSocket): void => {
  if (cached.idleTimer) {
    clearTimeout(cached.idleTimer);
  }

  cached.idleTimer = setTimeout(() => {
    if (cached.busy) {
      return;
    }

    closeSocket(cached.socket);
    socketCache.delete(key);
    clearSessionStreamFailures(key);
  }, SESSION_SOCKET_TTL_MS);
};

const connectWebSocket = (
  headers: Headers,
  signal?: AbortSignal
): Promise<WebSocketLike> => {
  const WebSocketCtor =
    webSocketConstructorOverride ??
    (WebSocket as unknown as WebSocketConstructor);
  if (signal?.aborted) {
    return Promise.reject(new Error("Request was aborted"));
  }

  return new Promise((resolve, reject) => {
    let socket: WebSocketLike;
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };
    const onOpen = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onError = (event: unknown): void =>
      fail(extractWebSocketError(event));
    const onClose = (event: unknown): void =>
      fail(extractWebSocketCloseError(event));
    const onAbort = (): void => {
      fail(new Error("Request was aborted"));
      terminateSocket(socket);
    };
    const onTimeout = (): void => {
      fail(
        new Error(`WebSocket connect timeout after ${CONNECT_TIMEOUT_MS}ms`)
      );
      terminateSocket(socket);
    };

    try {
      const socketHeaders: Record<string, string> = {};
      for (const [key, value] of headers) {
        socketHeaders[key] = value;
      }
      socket = new WebSocketCtor(resolveCodexWebSocketUrl(), {
        headers: socketHeaders,
      });
    } catch (error) {
      reject(extractWebSocketError(error));
      return;
    }

    // ws throws when it emits "error" with no listener, and the relay detaches
    // its own listeners before terminating a socket or caching it while idle.
    socket.addEventListener("error", ignoreSocketError);

    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    signal?.addEventListener("abort", onAbort);
    timeout = setTimeout(onTimeout, CONNECT_TIMEOUT_MS);
  });
};

const acquireSocket = async (
  headers: Headers,
  cacheKey: string | null,
  signal?: AbortSignal
): Promise<{
  socket: WebSocketLike;
  cached: CachedSocket | null;
  release(keep: boolean): void;
}> => {
  if (!cacheKey) {
    const socket = await connectWebSocket(headers, signal);
    const acquired = {
      socket,
      cached: null,
      release(keep: boolean): void {
        if (keep) {
          closeSocket(acquired.socket);
          return;
        }
        terminateSocket(acquired.socket);
      },
    };
    return acquired;
  }

  // Codex authenticates at upgrade time, not on each response.create.
  const credentialHash = Bun.CryptoHasher.hash(
    "sha256",
    JSON.stringify([
      headers.get("authorization"),
      headers.get(CODEX_ACCOUNT_ID_HEADER),
    ]),
    "hex"
  );
  let cached = socketCache.get(cacheKey);
  if (cached) {
    if (cached.busy) {
      cached.continuation = null;
      cached.skipNextContinuationStore = true;
      throw new Error("Codex WebSocket session is busy");
    }

    if (cached.idleTimer) {
      clearTimeout(cached.idleTimer);
      cached.idleTimer = null;
    }

    if (
      cached.credentialHash !== credentialHash ||
      !isSocketOpen(cached.socket) ||
      !isSocketFresh(cached)
    ) {
      closeSocket(cached.socket);
      socketCache.delete(cacheKey);
      cached = undefined;
    }
  }

  if (!cached) {
    if (pendingSocketKeys.has(cacheKey)) {
      suppressContinuationStoreKeys.add(cacheKey);
      throw new Error("Codex WebSocket session is connecting");
    }
    pendingSocketKeys.add(cacheKey);
    let socket: WebSocketLike;
    try {
      socket = await connectWebSocket(headers, signal);
    } catch (error) {
      suppressContinuationStoreKeys.delete(cacheKey);
      throw error;
    } finally {
      pendingSocketKeys.delete(cacheKey);
    }
    cached = {
      socket,
      credentialHash,
      connectedAt: Date.now(),
      busy: true,
      idleTimer: null,
      continuation: null,
      skipNextContinuationStore: suppressContinuationStoreKeys.delete(cacheKey),
    };
    socketCache.set(cacheKey, cached);
  }
  const session = cached;
  session.busy = true;
  return {
    socket: session.socket,
    cached: session,
    release(keep: boolean): void {
      if (!(keep && isSocketOpen(session.socket))) {
        terminateSocket(session.socket);
        socketCache.delete(cacheKey);
        return;
      }
      session.busy = false;
      scheduleExpiry(cacheKey, session);
    },
  };
};

export const closeCodexWebSocketSessions = (): void => {
  for (const cached of socketCache.values()) {
    if (cached.idleTimer) {
      clearTimeout(cached.idleTimer);
    }
    closeSocket(cached.socket);
  }
  socketCache.clear();
  for (const timer of fallbackSocketKeys.values()) {
    clearTimeout(timer);
  }
  fallbackSocketKeys.clear();
  streamFailureCounts.clear();
};

const withoutContinuationFields = (
  body: Record<string, unknown>
): Record<string, unknown> => {
  const {
    input: _input,
    previous_response_id: _previous,
    ...rest
  } = withoutTransportFields(body);
  return rest;
};

const withoutTransportFields = (
  body: Record<string, unknown>
): Record<string, unknown> => {
  const { background: _background, stream: _stream, ...rest } = body;
  return rest;
};

const sameJson = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const sameOptionalJson = (left: unknown, right: unknown): boolean =>
  (left === undefined && right === undefined) ||
  (left === undefined && right === null) ||
  (left === null && right === undefined) ||
  sameJson(left, right);

const matchesOptionalField = (
  inputItem: Record<string, unknown>,
  responseItem: Record<string, unknown>,
  field: string
): boolean =>
  inputItem[field] === undefined || inputItem[field] === responseItem[field];

const outputTextContent = (content: unknown): unknown[] | null => {
  if (!Array.isArray(content)) {
    return null;
  }
  const normalized: Array<{ text: unknown; type: "output_text" }> = [];
  for (const item of content) {
    if (!isObjectRecord(item) || item.type !== "output_text") {
      return null;
    }
    normalized.push({ type: "output_text", text: item.text });
  }
  return normalized;
};

const matchesMessageInput = (
  responseItem: Record<string, unknown>,
  inputItem: Record<string, unknown>
): boolean => {
  const responseContent = outputTextContent(responseItem.content);
  const inputContent = outputTextContent(inputItem.content);
  return (
    (responseItem.role === undefined || responseItem.role === "assistant") &&
    inputItem.role === "assistant" &&
    matchesOptionalField(inputItem, responseItem, "id") &&
    matchesOptionalField(inputItem, responseItem, "status") &&
    matchesOptionalField(inputItem, responseItem, "type") &&
    Boolean(responseContent) &&
    sameJson(inputContent, responseContent)
  );
};

const matchesFunctionCallInput = (
  responseItem: Record<string, unknown>,
  inputItem: Record<string, unknown>
): boolean =>
  inputItem.type === "function_call" &&
  matchesOptionalField(inputItem, responseItem, "id") &&
  matchesOptionalField(inputItem, responseItem, "status") &&
  inputItem.call_id === responseItem.call_id &&
  inputItem.name === responseItem.name &&
  inputItem.arguments === responseItem.arguments;

const matchesReasoningInput = (
  responseItem: Record<string, unknown>,
  inputItem: Record<string, unknown>
): boolean => {
  if (typeof responseItem.id !== "string") {
    return false;
  }
  if (inputItem.type === "item_reference") {
    return inputItem.id === responseItem.id;
  }
  const hasInputId = inputItem.id !== undefined;
  const hasMatchingEncryptedContent =
    typeof inputItem.encrypted_content === "string" &&
    inputItem.encrypted_content === responseItem.encrypted_content;
  return (
    inputItem.type === "reasoning" &&
    matchesOptionalField(inputItem, responseItem, "id") &&
    (hasInputId || hasMatchingEncryptedContent) &&
    sameJson(inputItem.summary, responseItem.summary ?? []) &&
    sameOptionalJson(
      inputItem.encrypted_content,
      responseItem.encrypted_content
    )
  );
};

const matchesLoweredResponseItem = (
  responseItem: unknown,
  inputItem: unknown
): boolean => {
  if (sameJson(responseItem, inputItem)) {
    return true;
  }
  if (!(isObjectRecord(responseItem) && isObjectRecord(inputItem))) {
    return false;
  }
  if (responseItem.type === "message") {
    return matchesMessageInput(responseItem, inputItem);
  }
  if (responseItem.type === "function_call") {
    return matchesFunctionCallInput(responseItem, inputItem);
  }
  if (responseItem.type === "reasoning") {
    return matchesReasoningInput(responseItem, inputItem);
  }
  return false;
};

const matchesLoweredResponseItems = (
  responseItems: readonly unknown[],
  inputItems: readonly unknown[]
): boolean => {
  if (responseItems.length !== inputItems.length) {
    return false;
  }
  return responseItems.every((responseItem, index) =>
    matchesLoweredResponseItem(responseItem, inputItems[index])
  );
};

const buildContinuationBody = (
  webSocketBody: Record<string, unknown>,
  continuation: ContinuationState | null
): Record<string, unknown> | null => {
  if (
    !continuation ||
    Object.hasOwn(webSocketBody, "previous_response_id") ||
    Object.hasOwn(continuation.lastRequestBody, "previous_response_id") ||
    !Array.isArray(webSocketBody.input) ||
    !Array.isArray(continuation.lastRequestBody.input) ||
    !sameJson(
      withoutContinuationFields(webSocketBody),
      withoutContinuationFields(continuation.lastRequestBody)
    )
  ) {
    return null;
  }

  const cachedInput = continuation.lastRequestBody.input;
  const baseline = [...cachedInput, ...continuation.lastResponseItems];
  if (webSocketBody.input.length < baseline.length) {
    return null;
  }

  const prefix = webSocketBody.input.slice(0, baseline.length);
  if (!sameJson(prefix, baseline)) {
    if (
      !sameJson(prefix.slice(0, cachedInput.length), cachedInput) ||
      !matchesLoweredResponseItems(
        continuation.lastResponseItems,
        prefix.slice(cachedInput.length)
      )
    ) {
      return null;
    }
  }

  return {
    ...webSocketBody,
    previous_response_id: continuation.lastResponseId,
    input: webSocketBody.input.slice(baseline.length),
  };
};

const encodeRequest = (body: Record<string, unknown>): string =>
  JSON.stringify({ ...body, type: "response.create" });

const encodeSse = (payload: unknown): Uint8Array =>
  textEncoder.encode(`data: ${JSON.stringify(payload)}\n\n`);

const encodeDoneSse = (): Uint8Array => textEncoder.encode("data: [DONE]\n\n");

const decodeMessageData = async (data: unknown): Promise<string | null> => {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    );
  }
  if (isObjectRecord(data) && typeof data.arrayBuffer === "function") {
    const arrayBuffer = (await data.arrayBuffer()) as ArrayBuffer;
    return new TextDecoder().decode(new Uint8Array(arrayBuffer));
  }
  return null;
};

const readMessageDataByteLength = (data: unknown): number => {
  if (typeof data === "string") {
    return textEncoder.encode(data).byteLength;
  }
  if (data instanceof ArrayBuffer) {
    return data.byteLength;
  }
  if (ArrayBuffer.isView(data)) {
    return data.byteLength;
  }
  if (isObjectRecord(data) && typeof data.size === "number") {
    return Math.max(0, data.size);
  }
  return 0;
};

const readPayloadStatus = (
  payload: Record<string, unknown>,
  fallback = 502
): number => {
  const status = payload.status ?? payload.status_code;
  if (typeof status === "number" && status >= 400 && status <= 599) {
    return status;
  }

  const error = isObjectRecord(payload.error) ? payload.error : null;
  const response = isObjectRecord(payload.response) ? payload.response : null;
  const responseError = isObjectRecord(response?.error) ? response.error : null;
  const errorType = error?.type ?? responseError?.type;
  const errorCode = error?.code ?? responseError?.code;
  if (
    errorType === "usage_limit_reached" ||
    errorCode === "rate_limit_exceeded"
  ) {
    return 429;
  }

  return fallback;
};

const isErrorPayload = (payload: Record<string, unknown>): boolean =>
  payload.type === "error" || payload.type === "response.failed";

const isLostContinuation = (payload: Record<string, unknown>): boolean => {
  if (!isErrorPayload(payload)) {
    return false;
  }
  const response = isObjectRecord(payload.response) ? payload.response : null;
  if (
    response?.usage != null ||
    (Array.isArray(response?.output) && response.output.length)
  ) {
    return false;
  }
  const error = payload.error ?? response?.error;
  const code = isObjectRecord(error) ? error.code : payload.code;
  return (
    code === "previous_response_not_found" ||
    code === "invalid_previous_response_id"
  );
};

const hasCompleteInput = (body: Record<string, unknown>): boolean =>
  body.conversation == null &&
  Array.isArray(body.input) &&
  body.input.length > 0 &&
  !body.input.some(
    (item) => isObjectRecord(item) && item.type === "item_reference"
  );

const isExpectedUsageLimitPayload = (
  payload: Record<string, unknown>
): boolean => {
  const { errorType, errorCode } = readUpstreamErrorFields(payload);
  return (
    errorType === "usage_limit_reached" ||
    errorType === "usage_not_included" ||
    errorType === "rate_limit_exceeded" ||
    errorCode === "usage_limit_reached" ||
    errorCode === "usage_not_included" ||
    errorCode === "rate_limit_exceeded"
  );
};

const isTerminalPayload = (payload: Record<string, unknown>): boolean =>
  payload.type === "response.completed" ||
  payload.type === "response.done" ||
  payload.type === "response.incomplete" ||
  isErrorPayload(payload);

const isConnectionLimitPayload = (payload: Record<string, unknown>): boolean =>
  payload.type === "error" &&
  isObjectRecord(payload.error) &&
  payload.error.code === CONNECTION_LIMIT_REACHED_CODE;

const isSessionConcurrencyError = (error: unknown): boolean =>
  error instanceof Error &&
  (error.message === "Codex WebSocket session is busy" ||
    error.message === "Codex WebSocket session is connecting");

const isUserCancelledStage = (stage: string): boolean =>
  stage === "request_aborted" || stage === "downstream_cancel";

const isCacheableFinalEvent = (
  eventType: unknown,
  responseStatus: string | null
): boolean =>
  (eventType === "response.completed" || eventType === "response.done") &&
  (!responseStatus || responseStatus === "completed");

const buildWebSocketHeaders = (
  headers: Headers,
  requestId: string
): Headers => {
  const nextHeaders = new Headers(headers);
  nextHeaders.delete("accept");
  nextHeaders.delete("connection");
  nextHeaders.delete("content-length");
  nextHeaders.delete("content-type");
  nextHeaders.delete("host");
  nextHeaders.delete("transfer-encoding");
  nextHeaders.delete("upgrade");
  mergeHeaderValue(nextHeaders, "OpenAI-Beta", CODEX_WEBSOCKET_BETA_HEADER);
  mergeHeaderValue(
    nextHeaders,
    CODEX_BETA_FEATURES_HEADER,
    CODEX_BETA_FEATURES
  );
  applyCodexSessionHeaders(nextHeaders, requestId);
  return nextHeaders;
};

export const tryProxyCodexWebSocket = async (
  input: CodexWebSocketInput
): Promise<Response | null> => {
  const body = input.bodyJson;
  if (
    !body ||
    readBooleanField(body, "stream") !== true ||
    readBooleanField(body, "background") === true
  ) {
    return null;
  }

  const sessionId = input.sessionId ?? readCodexSessionId(body, input.headers);
  const requestId = input.upstreamSessionId
    ? input.upstreamSessionId
    : sessionId
      ? await namespaceCodexKey(input.accountKey, sessionId)
      : crypto.randomUUID();
  // OpenCode children share their parent's upstream affinity, but each
  // session needs its own socket and response history.
  const openCodeSessionId = readString(
    input.headers.get("x-opencode-session-id")
  );
  const cacheKey =
    sessionId || openCodeSessionId
      ? JSON.stringify([input.accountKey, sessionId, openCodeSessionId])
      : null;
  const headers = buildWebSocketHeaders(input.headers, requestId);

  if (isCompactionRequest(body, input.headers)) {
    markSessionFallback(cacheKey);
    return null;
  }

  if (cacheKey && fallbackSocketKeys.has(cacheKey)) {
    return null;
  }

  let acquired: Awaited<ReturnType<typeof acquireSocket>> | null = null;
  const fullBody = withoutTransportFields(body);
  let requestKind: "original" | "synthesized_delta" | "recovery";
  let requestPayloadText: string;
  try {
    acquired = await acquireSocket(headers, cacheKey, input.signal);
    const continuation = acquired.cached?.continuation ?? null;
    if (acquired.cached) {
      acquired.cached.continuation = null;
    }
    const continuationBody = buildContinuationBody(fullBody, continuation);
    requestKind = continuationBody ? "synthesized_delta" : "original";
    requestPayloadText = encodeRequest(continuationBody ?? fullBody);
  } catch (error) {
    acquired?.release(false);
    if (!input.signal?.aborted && !isSessionConcurrencyError(error)) {
      recordSessionStreamFailure(cacheKey);
    }
    return null;
  }

  const active = acquired;
  const startedAt = Date.now();
  const trackDiagnostics = createCodexStreamDiagnostics({
    providerAccountId: input.providerAccountId,
    requestId,
    transport: "websocket",
    startedAt,
  });

  const responseItems: unknown[] = [];
  let responseId: string | null = null;
  let finalEventType: unknown = null;
  let finalResponseStatus: string | null = null;
  let keepSocket = true;
  let settled = false;
  let terminal = false;
  let failure: unknown = null;
  let canFallback = true;
  let emittedPayload = false;
  let connectionLimitAttempts = 0;
  let responseIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let clearStreamKeepAlive: (() => void) | null = null;
  let onStreamEnd: CodexWebSocketInput["onStreamEnd"];
  let payloadCount = 0;
  let lastUpstreamEventAt = startedAt;
  let lastDownstreamWriteAt = startedAt;
  let socketEpoch = 0;
  let messageChain = Promise.resolve();
  let wake: (() => void) | null = null;
  let bufferedFrameCount = 0;
  let bufferedFrameBytes = 0;
  const queue: Array<{
    payload: Record<string, unknown>;
    bytes: number;
  }> = [];

  const logStreamAnomaly = (event: string, fields = {}): void => {
    const log =
      event === "codex_websocket_stream_failed" && emittedPayload
        ? logError
        : logWarn;
    log(event, {
      provider: "codex",
      providerAccountId: input.providerAccountId,
      transport: "websocket",
      elapsedMs: Date.now() - startedAt,
      hasSession: Boolean(sessionId),
      emittedPayload,
      terminal,
      queueLength: queue.length,
      bufferedFrameCount,
      bufferedFrameBytes,
      connectionLimitAttempts,
      requestBytes: Buffer.byteLength(requestPayloadText),
      requestId,
      payloadCount,
      upstreamIdleMs: Date.now() - lastUpstreamEventAt,
      downstreamIdleMs: Date.now() - lastDownstreamWriteAt,
      ...fields,
    });
  };

  const wakePull = (): void => {
    if (!wake) {
      return;
    }
    const resolve = wake;
    wake = null;
    resolve();
  };

  const clearResponseIdleTimer = (): void => {
    if (!responseIdleTimer) {
      return;
    }
    clearTimeout(responseIdleTimer);
    responseIdleTimer = null;
  };

  const resetResponseIdleTimer = (stage: string): void => {
    if (settled) {
      return;
    }
    clearResponseIdleTimer();
    responseIdleTimer = setTimeout(() => {
      fail(stage, new Error(stage));
    }, RESPONSE_IDLE_TIMEOUT_MS);
  };

  let firstPayloadResolve: ((payload: Record<string, unknown>) => void) | null =
    null;
  let firstPayloadReject: ((error: unknown) => void) | null = null;
  const firstPayload = new Promise<Record<string, unknown>>(
    (resolve, reject) => {
      firstPayloadResolve = resolve;
      firstPayloadReject = reject;
    }
  );

  const cleanup = (): void => {
    clearResponseIdleTimer();
    active.socket.removeEventListener("message", onMessage);
    active.socket.removeEventListener("error", onError);
    active.socket.removeEventListener("close", onClose);
    input.signal?.removeEventListener("abort", onAbort);
  };

  const attachSocketListeners = (): void => {
    active.socket.addEventListener("message", onMessage);
    active.socket.addEventListener("error", onError);
    active.socket.addEventListener("close", onClose);
  };

  const sendRequest = (): void => {
    if (settled) {
      return;
    }
    if (input.signal?.aborted) {
      fail("request_aborted", new Error("Request was aborted"));
      return;
    }
    if (!isSocketOpen(active.socket)) {
      fail("send_failed", new Error("WebSocket closed before send"));
      return;
    }
    try {
      resetResponseIdleTimer("idle_timeout_sending_websocket_request");
      const sendEpoch = socketEpoch;
      // Even a failed write can reach Codex.
      canFallback = false;
      active.socket.send(requestPayloadText, (error?: Error) => {
        // Terminated sockets flush pending send callbacks with an error;
        // ignore callbacks from sockets replaced by a connection retry.
        if (settled || sendEpoch !== socketEpoch) {
          return;
        }
        if (error) {
          fail("send_failed", extractWebSocketError(error));
          return;
        }
        resetResponseIdleTimer("idle_timeout_waiting_for_websocket");
      });
    } catch (error) {
      fail("send_failed", extractWebSocketError(error));
    }
  };

  const retryOnFreshSocket = async (failureStage: string): Promise<void> => {
    // Invalidate events already dispatched (or still queued) from the socket
    // being replaced; they must not fail the retried stream.
    socketEpoch++;
    clearResponseIdleTimer();
    active.socket.removeEventListener("message", onMessage);
    active.socket.removeEventListener("error", onError);
    active.socket.removeEventListener("close", onClose);
    terminateSocket(active.socket);

    try {
      const nextSocket = await connectWebSocket(headers, input.signal);
      if (settled) {
        // A downstream cancel or abort raced the retry; do not leak the
        // freshly opened socket.
        terminateSocket(nextSocket);
        return;
      }
      active.socket = nextSocket;
      if (active.cached) {
        active.cached.socket = nextSocket;
        active.cached.connectedAt = Date.now();
      }
      attachSocketListeners();
      sendRequest();
    } catch (error) {
      fail(failureStage, error);
    }
  };

  const fail = (stage: string, error: unknown, fields = {}): void => {
    if (settled) {
      return;
    }
    settled = true;
    keepSocket = false;
    failure = error;
    clearStreamKeepAlive?.();
    cleanup();
    active.release(false);
    if (!isUserCancelledStage(stage)) {
      const webSocketCloseCode = readWebSocketCloseCode(error);
      const closed = stage === "socket_closed_before_terminal";
      // Accept duplicate risk on a silent close. Count events across retries.
      if (closed && payloadCount === 0) {
        canFallback = true;
      }
      const immediateFallback = closed && webSocketCloseCode !== null;
      if (immediateFallback) {
        markSessionFallback(cacheKey);
      }
      const failureCount =
        stage === "relay_queue_overflow"
          ? 0
          : recordSessionStreamFailure(cacheKey);
      logStreamAnomaly("codex_websocket_stream_failed", {
        stage,
        failureCount,
        immediateFallback,
        webSocketCloseCode,
        ...webSocketErrorLogFields(error),
        ...fields,
      });
    }
    firstPayloadReject?.(error);
    wakePull();
    onStreamEnd?.(isUserCancelledStage(stage) ? 499 : 502);
  };

  const finish = (statusCode: number): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearStreamKeepAlive?.();
    cleanup();
    const canStoreContinuation = Boolean(
      active.cached &&
      keepSocket &&
      responseId &&
      isCacheableFinalEvent(finalEventType, finalResponseStatus) &&
      !active.cached.skipNextContinuationStore
    );
    if (active.cached) {
      if (canStoreContinuation && responseId) {
        active.cached.continuation = {
          lastRequestBody: fullBody,
          lastResponseId: responseId,
          lastResponseItems: responseItems,
        };
      }
      active.cached.skipNextContinuationStore = false;
    }
    if (isCacheableFinalEvent(finalEventType, finalResponseStatus)) {
      clearSessionStreamFailures(cacheKey);
    }
    active.release(keepSocket);
    wakePull();
    onStreamEnd?.(statusCode);
  };

  const onAbort = (): void =>
    fail("request_aborted", new Error("Request was aborted"));

  const onError = (event: unknown): void => {
    const eventEpoch = socketEpoch;
    // Serialize behind in-flight message handling so an error event cannot
    // clobber a terminal payload that is still being processed.
    messageChain = messageChain
      .then(() => {
        if (terminal || eventEpoch !== socketEpoch) {
          wakePull();
          return;
        }
        fail("socket_error", extractWebSocketError(event));
      })
      .catch((error: unknown) => {
        fail("message_parse_failed", error);
      });
  };

  const onClose = (event: unknown): void => {
    const eventEpoch = socketEpoch;
    messageChain = messageChain
      .then(() => {
        if (terminal || eventEpoch !== socketEpoch) {
          // A stale close must not fail the stream or mark session fallback.
          wakePull();
          return;
        }
        fail(
          "socket_closed_before_terminal",
          extractWebSocketCloseError(event)
        );
      })
      .catch((error: unknown) => {
        fail("message_parse_failed", error);
      });
  };

  const releaseBufferedFrame = (frameBytes: number): void => {
    bufferedFrameCount = Math.max(0, bufferedFrameCount - 1);
    bufferedFrameBytes = Math.max(0, bufferedFrameBytes - frameBytes);
  };

  const handleMessage = async (
    event: unknown,
    reservedBytes: number
  ): Promise<{ bytes: number; queued: boolean }> => {
    if (settled) {
      return { bytes: reservedBytes, queued: false };
    }
    const text = await decodeMessageData(
      isObjectRecord(event) ? event.data : null
    );
    if (settled || !text) {
      return { bytes: reservedBytes, queued: false };
    }

    const frameBytes = textEncoder.encode(text).byteLength;
    bufferedFrameBytes += frameBytes - reservedBytes;
    if (bufferedFrameBytes > MAX_RELAY_QUEUE_BYTES) {
      const stage =
        frameBytes > MAX_RELAY_QUEUE_BYTES
          ? "relay_frame_too_large"
          : "relay_queue_overflow";
      fail(stage, new Error("Codex WebSocket queue overflow"), {
        reason:
          frameBytes > MAX_RELAY_QUEUE_BYTES ? "frame_too_large" : "bytes",
        frameBytes,
        maxQueueFrames: MAX_RELAY_QUEUE_FRAMES,
        maxQueueBytes: MAX_RELAY_QUEUE_BYTES,
      });
      return { bytes: frameBytes, queued: false };
    }

    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(text) as unknown;
    } catch {
      fail(
        "message_parse_failed",
        new Error("Codex WebSocket frame contains invalid JSON"),
        { parseCategory: "invalid_json", frameBytes }
      );
      return { bytes: frameBytes, queued: false };
    }
    if (!isObjectRecord(parsedPayload)) {
      logStreamAnomaly("codex_websocket_invalid_frame", {
        parseCategory: "non_object_payload",
        frameBytes,
      });
      return { bytes: frameBytes, queued: false };
    }
    if (terminal) {
      return { bytes: frameBytes, queued: false };
    }
    trackDiagnostics(parsedPayload);
    const shapeIssue = readOpenAiResponsesEventShapeIssue(parsedPayload);
    if (shapeIssue) {
      logStreamAnomaly("codex_websocket_invalid_frame", {
        parseCategory: "invalid_field_type",
        eventType: shapeIssue.eventType,
        fields: shapeIssue.fields,
        frameBytes,
      });
    }
    const payload = normalizeOpenAiResponsesEvent(parsedPayload);
    if (payload.type === "codex.rate_limits") {
      input.onLiveLimits?.(readCodexLiveLimitsEvent(payload));
    }
    resetResponseIdleTimer("idle_timeout_waiting_for_websocket");
    payloadCount++;
    lastUpstreamEventAt = Date.now();

    if (!emittedPayload && requestKind !== "recovery") {
      if (
        requestKind === "synthesized_delta" &&
        isLostContinuation(payload) &&
        hasCompleteInput(fullBody)
      ) {
        // Only a proxy-generated delta has a full request to restore. The
        // replacement is the last attempt, even if it hits a connection limit.
        requestKind = "recovery";
        requestPayloadText = encodeRequest(fullBody);
        await retryOnFreshSocket("continuation_retry_failed");
        return { bytes: frameBytes, queued: false };
      }
      if (isConnectionLimitPayload(payload)) {
        // This explicit rejection precedes admission of the turn on this socket.
        canFallback = true;
        if (connectionLimitAttempts >= CONNECTION_LIMIT_RETRIES) {
          fail(
            "connection_limit_retries_exhausted",
            new Error(CONNECTION_LIMIT_REACHED_CODE)
          );
        } else {
          connectionLimitAttempts++;
          await retryOnFreshSocket("connection_limit_retry_failed");
        }
        return { bytes: frameBytes, queued: false };
      }
    }

    if (isTerminalPayload(payload)) {
      clearResponseIdleTimer();
      terminal = true;
      finalEventType = payload.type;
      finalResponseStatus = isObjectRecord(payload.response)
        ? readString(payload.response.status)
        : null;
    }
    // First-frame errors return JSON and are accounted for by the route.
    if (!emittedPayload && !isErrorPayload(payload)) {
      onStreamEnd = input.onStreamEnd;
    }
    emittedPayload = true;
    queue.push({ payload, bytes: frameBytes });
    if (queue.length === 1) {
      firstPayloadResolve?.(payload);
    }
    wakePull();
    return { bytes: frameBytes, queued: true };
  };

  const onMessage = (event: unknown): void => {
    if (settled) {
      return;
    }
    const reservedBytes = readMessageDataByteLength(
      isObjectRecord(event) ? event.data : null
    );
    if (
      bufferedFrameCount + 1 > MAX_RELAY_QUEUE_FRAMES ||
      bufferedFrameBytes + reservedBytes > MAX_RELAY_QUEUE_BYTES
    ) {
      const frameTooLarge = reservedBytes > MAX_RELAY_QUEUE_BYTES;
      fail(
        frameTooLarge ? "relay_frame_too_large" : "relay_queue_overflow",
        new Error("Codex WebSocket queue overflow"),
        {
          reason:
            bufferedFrameCount + 1 > MAX_RELAY_QUEUE_FRAMES
              ? "frames"
              : frameTooLarge
                ? "frame_too_large"
                : "bytes",
          frameBytes: reservedBytes,
          maxQueueFrames: MAX_RELAY_QUEUE_FRAMES,
          maxQueueBytes: MAX_RELAY_QUEUE_BYTES,
        }
      );
      return;
    }
    bufferedFrameCount++;
    bufferedFrameBytes += reservedBytes;
    const eventEpoch = socketEpoch;
    messageChain = messageChain
      .then(async () => {
        if (eventEpoch !== socketEpoch) {
          releaseBufferedFrame(reservedBytes);
          return;
        }
        const handled = await handleMessage(event, reservedBytes);
        if (!handled.queued) {
          releaseBufferedFrame(handled.bytes);
        }
      })
      .catch((error: unknown) => {
        releaseBufferedFrame(reservedBytes);
        fail("message_parse_failed", error);
      });
  };

  attachSocketListeners();
  input.signal?.addEventListener("abort", onAbort);

  sendRequest();

  let first: Record<string, unknown>;
  try {
    first = await firstPayload;
  } catch {
    if (canFallback) {
      return null;
    }
    return Response.json(
      {
        error: {
          type: "upstream_delivery_unknown",
          message:
            "Codex may have received the request, but its outcome is unknown.",
        },
      },
      { status: 502, headers: { "x-should-retry": "false" } }
    );
  }

  if (isErrorPayload(first)) {
    keepSocket = false;
    const status = readPayloadStatus(first);
    finish(status);
    return Response.json(first, { status });
  }

  const processPayload = (
    payload: Record<string, unknown>,
    controller: ReadableStreamDefaultController<Uint8Array>
  ): void => {
    const usage = readOpenAiResponsesUsageFromSseEvent(payload);
    if (usage) {
      input.onTokenUsage?.(usage);
    }

    if (isObjectRecord(payload.response)) {
      responseId = readString(payload.response.id) ?? responseId;
    }
    if (payload.type === "response.output_item.done") {
      responseItems.push(payload.item);
    }

    controller.enqueue(encodeSse(payload));
    lastDownstreamWriteAt = Date.now();
    if (isTerminalPayload(payload)) {
      terminal = true;
      finalEventType = payload.type;
      finalResponseStatus = isObjectRecord(payload.response)
        ? readString(payload.response.status)
        : null;
      let status = 200;
      if (payload.type === "response.incomplete") {
        keepSocket = false;
        const details = isObjectRecord(payload.response)
          ? payload.response.incomplete_details
          : null;
        if (
          !isObjectRecord(details) ||
          details.reason !== "max_output_tokens"
        ) {
          status = 502;
        }
        logStreamAnomaly("codex_websocket_response_incomplete", {
          responseStatus: readOpenAiResponseStatus(finalResponseStatus),
        });
      }
      if (isErrorPayload(payload)) {
        keepSocket = false;
        status = readPayloadStatus(payload, readStreamErrorStatus(payload));
        if (!isExpectedUsageLimitPayload(payload)) {
          logStreamAnomaly("codex_websocket_error_payload", {
            responseStatus: readOpenAiResponseStatus(finalResponseStatus),
            ...readUpstreamErrorFields(payload),
          });
        }
      }
      controller.enqueue(encodeDoneSse());
      lastDownstreamWriteAt = Date.now();
      finish(status);
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller): void {
      clearStreamKeepAlive = createSseKeepAlive(controller, {
        onKeepAlive: () => {
          lastDownstreamWriteAt = Date.now();
        },
      }).clear;
    },
    async pull(controller): Promise<void> {
      while (!queue.length && !settled) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }

      if (queue.length) {
        const entry = queue.shift();
        if (entry) {
          releaseBufferedFrame(entry.bytes);
          try {
            processPayload(entry.payload, controller);
          } catch (error) {
            fail("downstream_enqueue_failed", error);
            controller.error(error);
          }
        }
        return;
      }

      if (failure) {
        controller.error(failure);
        return;
      }

      controller.close();
    },
    cancel(): void {
      clearStreamKeepAlive?.();
      if (settled) {
        return;
      }
      fail("downstream_cancel", new Error("Response stream was cancelled"));
    },
  });

  return new Response(stream, { headers: createSseResponseHeaders() });
};
