import { Hono, type Context } from "hono";

import { db } from "../../db";
import { lookupCacheGeneration, readStableLookup } from "../../db/lookup-cache";
import { findActiveApiKeyByValue } from "../../db/repositories/api-keys";
import {
  buildRequestUsageRow,
  MISSING_PROVIDER_ACCOUNT_ID,
} from "../../db/repositories/request-usage";
import type { ProviderAccountRecord } from "../../db/repositories/provider-accounts";
import { getRoutingSettings } from "../../db/repositories/routing-settings";
import { recordProviderAccountLiveLimits } from "../../domain/providers/provider-account-tracking";
import {
  automaticAccounts,
  eligibleAccounts,
  findRoutingPool,
  prepareRoutedAccount,
  ProviderAccountNeedsReauthorizationError,
  refreshProviderAccountAfterAuthFailure,
} from "../../domain/providers/provider-service";
import {
  observeTurn,
  routeConversation,
  RoutingChangedError,
  type ConversationRoute,
} from "../../domain/routing/affinity";
import {
  codexModelAccessFor,
  isPortableCodexRequest,
  isSelfContainedCodexRequest,
} from "../../domain/routing/codex";
import {
  admitFailover,
  chooseFailover,
  restClaudeAccount,
} from "../../domain/routing/failover";
import {
  readClaudeLiveLimits,
  readCodexLiveLimits,
} from "../../providers/account-tracking/live-limits";
import { prepareClaudeProxyRequest } from "../../providers/proxies/claude-proxy";
import { isEventStreamResponse } from "../../providers/proxies/response";
import {
  encodeCodexFallbackRequestBody,
  encodeCodexRequestBody,
  isCodexCompressedBodyRejection,
  namespaceCodexKey,
  prepareCodexProxyRequest,
  readCodexPromptCacheKey,
  readCodexSessionId,
} from "../../providers/proxies/codex-proxy";
import { tryProxyCodexWebSocket } from "../../providers/proxies/codex-websocket";
import { readUpstreamErrorPayload } from "../../providers/proxies/upstream-error";
import {
  classifyUsageLimit,
  createUsageLimitResponse,
  rewriteUsageLimitResponse,
} from "../../providers/proxies/usage-limit-response";
import {
  createPromptCacheTracker,
  readPromptCacheRequest,
  type PromptCacheTurn,
} from "../../usage/prompt-cache";
import type { UsageRequestSource } from "../../usage/request-outcome";
import { createUsageBuffer } from "../../usage/usage-buffer";
import {
  isTokenUsagePopulated,
  type TokenUsage,
} from "../../usage/token-usage";
import { isObjectRecord, readBooleanField } from "../../utils/object";
import { logWarn } from "../../utils/log";
import { sendWithAuthReplay } from "../auth-replay";
import {
  proxyScopeError,
  routingChangedResponse,
} from "../middleware/api-key-auth";
import { createUpstreamProxyHeaders } from "../proxy-headers";
import { createUpstreamFailureLogger } from "../upstream-failure-log";
import {
  parseModelForProxyRoute,
  proxyRouteTable,
  type ProxyRoute,
} from "../proxy-routing";

const proxyErrorResponse = (message: string, type = "proxy_error") => ({
  error: {
    message,
    type,
  },
});

const CODEX_SSE_HEADER_TIMEOUT_MS = 5 * 60 * 1000;
const CODEX_WEBSOCKET_ENABLED =
  process.env.CODEX_WEBSOCKET_ENABLED?.trim().toLowerCase() === "true";

const createCodexSseHeaderTimeout = (): {
  signal: AbortSignal;
  clear(): void;
  error(): Error | undefined;
} => {
  const controller = new AbortController();
  let error: Error | undefined;
  const timeout = setTimeout(() => {
    error = new Error(
      `Codex SSE response headers timed out after ${CODEX_SSE_HEADER_TIMEOUT_MS}ms`
    );
    controller.abort(error);
  }, CODEX_SSE_HEADER_TIMEOUT_MS);

  return {
    signal: controller.signal,
    clear(): void {
      clearTimeout(timeout);
    },
    error: () => error,
  };
};

const usageBuffer = createUsageBuffer(db);
const promptCacheTracker = createPromptCacheTracker();
const upstreamFailureLogger = createUpstreamFailureLogger();

const logUpstreamResponse = async (
  response: Response,
  route: ProxyRoute,
  providerAccountId: string,
  apiKeyId: string,
  startedAt: number
): Promise<unknown> => {
  if (response.ok) {
    return null;
  }
  const payload = await readUpstreamErrorPayload(response);
  upstreamFailureLogger.log({
    provider: route.provider,
    providerAccountId,
    apiKeyId,
    endpoint: route.endpoint,
    status: response.status,
    elapsedMs: Date.now() - startedAt,
    requestId:
      response.headers.get("x-request-id") ??
      response.headers.get("request-id"),
    payload,
  });
  return payload;
};

export const flushProxyUsage = (): Promise<void> => usageBuffer.flush();

export const flushProxyFailureLogs = (): Promise<void> =>
  Promise.resolve(upstreamFailureLogger.flush());

type BunFetchRequestInit = RequestInit & {
  timeout?: number | false;
};

const fetchProxyUpstream = async (input: {
  url: string;
  method: string;
  headers: Headers;
  body: BodyInit;
  signal: AbortSignal;
  useCodexSseHeaderTimeout: boolean;
}): Promise<Response> => {
  const headerTimeout = input.useCodexSseHeaderTimeout
    ? createCodexSseHeaderTimeout()
    : null;
  const requestInit: BunFetchRequestInit = {
    method: input.method,
    headers: input.headers,
    body: input.body,
    timeout: false,
    signal: input.signal,
  };
  if (headerTimeout) {
    requestInit.signal = AbortSignal.any([input.signal, headerTimeout.signal]);
  }

  try {
    return await fetch(input.url, requestInit);
  } catch (error) {
    const timeoutError = headerTimeout?.error();
    if (timeoutError && !input.signal.aborted) throw timeoutError;
    throw error;
  } finally {
    headerTimeout?.clear();
  }
};

type UsageRecorderInput = {
  startedAt: number;
  apiKeyId: string;
  route: ProxyRoute;
  model: string;
  promptCache: PromptCacheTurn | null;
  getProviderAccountId: () => string;
};

type ProxyAttempt = {
  response: Response;
  transformResponse: ((response: Response) => Promise<Response>) | null;
};

const createUsageRecorder = (input: UsageRecorderInput) => {
  let requestPersisted = false;
  let latestTokenUsage: TokenUsage | null = null;
  let promptCache = input.promptCache;

  const recordRequestCounters = (
    statusCode: number,
    occurredAt: number,
    source: UsageRequestSource,
    tokenUsage?: TokenUsage | null
  ): void => {
    const usageInput = {
      apiKeyId: input.apiKeyId,
      providerAccountId: input.getProviderAccountId(),
      provider: input.route.provider,
      endpoint: input.route.endpoint,
      model: input.model,
      source,
      statusCode,
      durationMs: occurredAt - input.startedAt,
      occurredAt,
      ...(tokenUsage !== undefined ? { tokenUsage } : {}),
    };
    usageBuffer.add(buildRequestUsageRow(usageInput));
  };

  return {
    onTokenUsage(tokenUsage: TokenUsage): void {
      // Both stream relays report usage before the terminal status.
      if (requestPersisted || !isTokenUsagePopulated(tokenUsage)) {
        return;
      }

      let usage = tokenUsage;
      if (promptCache) {
        const miss = promptCacheTracker.observe(promptCache, {
          providerAccountId: input.getProviderAccountId(),
          usage,
        });
        promptCache = null;
        if (miss) {
          usage = { ...usage, cacheMiss: miss };
        }
      }
      latestTokenUsage = usage;
    },
    recordImmediate(statusCode: number): void {
      if (requestPersisted) return;
      requestPersisted = true;
      recordRequestCounters(statusCode, Date.now(), "proxy");
    },
    recordRefusal(occurredAt: number): void {
      recordRequestCounters(429, occurredAt, "upstream");
    },
    recordFinal(
      statusCode: number,
      occurredAt = Date.now()
    ): TokenUsage | null | undefined {
      if (requestPersisted) return undefined;
      requestPersisted = true;
      recordRequestCounters(
        statusCode,
        occurredAt,
        "upstream",
        latestTokenUsage
      );
      return latestTokenUsage;
    },
  };
};

// A binding write or credential refresh can outlive a key edit. Read through
// the same generation caches for the initial choice, reconciliation and replay.
const proxyPoolReader = (
  context: Context,
  route: ProxyRoute,
  model: string | null
) => {
  const credential = context.get("apiKey");
  const scopes = context.get("proxyApiKeyAccountScopeIds");
  return async () => {
    const pool = await readStableLookup(async () => {
      let ids = scopes;
      if (credential) {
        const key = await findActiveApiKeyByValue(
          db,
          credential.key,
          Date.now()
        );
        if (
          !key ||
          key.id !== credential.id ||
          proxyScopeError(key, route, model)
        )
          return { pinned: true, accounts: [] };
        ids = key.accountScopes;
      }
      return findRoutingPool(db, route.provider, ids);
    });
    if (!pool) throw new RoutingChangedError();
    return pool;
  };
};

const proxyRequest = async (
  context: Context,
  route: ProxyRoute
): Promise<Response> => {
  const startedAt = Date.now();
  context.set("proxyLogContext", {
    provider: route.provider,
    endpoint: route.endpoint,
  });
  const apiKeyId = context.get("proxyApiKeyId");
  let providerAccountId = MISSING_PROVIDER_ACCOUNT_ID;

  const requestUrl = new URL(context.req.url);
  const {
    text: requestBodyText,
    parsed: parsedRequestBody,
    model: requestedModel,
  } = context.get("proxyRequestBody");
  const parsedModel = parseModelForProxyRoute(requestedModel, route);
  const usageModel = parsedModel.upstreamModel ?? "";

  let requestBodyJson = parsedRequestBody;
  let requestBody = requestBodyText;
  if (
    parsedModel.rawModel &&
    parsedModel.upstreamModel &&
    parsedModel.rawModel !== parsedModel.upstreamModel &&
    isObjectRecord(parsedRequestBody)
  ) {
    requestBodyJson = {
      ...parsedRequestBody,
      model: parsedModel.upstreamModel,
    };
    requestBody = JSON.stringify(requestBodyJson);
  }

  const promptCacheRequest = readPromptCacheRequest(route.provider, {
    apiKeyId,
    model: usageModel,
    headers: context.req.raw.headers,
    body: requestBodyJson,
    ...(route.operation ? { operation: route.operation } : {}),
  });
  const usageRecorder = createUsageRecorder({
    startedAt,
    apiKeyId,
    route,
    model: usageModel,
    promptCache:
      promptCacheRequest && promptCacheTracker.begin(promptCacheRequest),
    getProviderAccountId: () => providerAccountId,
  });

  const request = promptCacheRequest?.affinity ?? null;
  const missingAccount = (pinned: boolean) => {
    const status = pinned ? 403 : 400;
    usageRecorder.recordImmediate(status);
    return context.json(
      proxyErrorResponse(
        pinned
          ? `No scoped ${route.provider} account is available for this API key`
          : `No primary ${route.provider} account is configured`,
        pinned ? "account_scope_missing" : "account_missing"
      ),
      status
    );
  };
  const readPool = proxyPoolReader(context, route, requestedModel);
  let selection: ConversationRoute;
  const stillAllowed = async (candidate: ProviderAccountRecord | null) => {
    if (!candidate) return null;
    selection.pool = await readPool();
    return (
      eligibleAccounts(selection.pool, Date.now()).find(
        (current) => current.id === candidate.id
      ) ?? null
    );
  };
  let account: ProviderAccountRecord | null;
  try {
    // Reject orphaned pins before looking up or creating a conversation.
    if (request && context.get("proxyApiKeyAccountScopeIds")?.length) {
      const pool = await readPool();
      if (pool.pinned && !pool.accounts.length) return missingAccount(true);
    }
    const original = {
      route,
      headers: context.req.raw.headers,
      body: parsedRequestBody,
    };
    selection = await routeConversation(db, {
      apiKeyId,
      provider: route.provider,
      model: usageModel,
      request,
      signal: context.req.raw.signal,
      readPool,
      allowAmbiguous:
        !!request?.history?.ambiguous && isSelfContainedCodexRequest(original),
      // A first sighting after rollout can already have a warm Claude history.
      portable:
        route.provider === "claude"
          ? !!request &&
            !request.history &&
            isObjectRecord(parsedRequestBody) &&
            Array.isArray(parsedRequestBody.messages) &&
            parsedRequestBody.messages.length === 1 &&
            parsedRequestBody.messages[0]?.role === "user"
          : isPortableCodexRequest({
              ...original,
              sessionId: request && !request.history ? request.id : null,
            }),
    });
    if (selection.blocked === "frozen") throw new RoutingChangedError();
    if (selection.blocked === "pool") {
      usageRecorder.recordImmediate(400);
      return context.json(
        proxyErrorResponse(
          `No ${route.provider} account is available for automatic routing. Include a healthy account in the pool or pin this key to an account.`,
          "account_pool_empty"
        ),
        400
      );
    }
    if (selection.blocked) {
      const owner = selection.blocked === "owner";
      const status = owner ? 409 : 400;
      usageRecorder.recordImmediate(status);
      return context.json(
        proxyErrorResponse(
          owner
            ? "The account for this Codex history is unavailable. Restore access or start a fresh session."
            : "This Codex model is unavailable for this session. Choose another model or start a fresh session.",
          owner ? "conversation_account_unavailable" : "model_unavailable"
        ),
        status
      );
    }
    const generation = lookupCacheGeneration();
    account = await prepareRoutedAccount(
      db,
      route.provider,
      Date.now(),
      selection
    );
    if (generation !== lookupCacheGeneration() || account !== selection.account)
      account = await stillAllowed(account);
    selection.account = account;
  } catch (error) {
    if (error instanceof RoutingChangedError) {
      usageRecorder.recordImmediate(503);
      return routingChangedResponse(context);
    }
    usageRecorder.recordImmediate(502);
    return context.json(
      error instanceof ProviderAccountNeedsReauthorizationError
        ? proxyErrorResponse(error.message, "account_reauthorization_required")
        : proxyErrorResponse(
            `Failed to refresh ${route.provider} account token`,
            "token_refresh_failed"
          ),
      502
    );
  }

  if (!account) return missingAccount(selection.pool.pinned);

  const headers = createUpstreamProxyHeaders(context.req.raw.headers);
  let sendAttempt: (account: ProviderAccountRecord) => Promise<ProxyAttempt>;
  let respondedAt = 0;
  let failedOver = false;
  let release: (() => void) | undefined;
  const releaseFailover = () => {
    release?.();
    release = undefined;
  };
  // The first WebSocket frame can complete the stream before send resolves.
  const recordFinal = (status: number, at = Date.now()): void => {
    const usage = usageRecorder.recordFinal(status, at);
    if (usage === undefined) return;
    observeTurn(db, {
      binding: selection.binding,
      request,
      providerAccountId,
      startedAt,
      status,
      usage,
      failover: failedOver ? selection.resolve : null,
    }).catch(() =>
      logWarn("binding_observation_failed", { provider: route.provider })
    );
  };
  const onStreamEnd = (status: number) => {
    releaseFailover();
    recordFinal(status, respondedAt || Date.now());
  };

  switch (route.provider) {
    case "codex": {
      const codexSessionId = readCodexSessionId(requestBodyJson, headers);
      const promptCacheKey = readCodexPromptCacheKey(requestBodyJson);
      sendAttempt = async (attemptAccount) => {
        const accountKey = `${apiKeyId}:${attemptAccount.id}`;
        const codexUpstreamSessionId = codexSessionId
          ? await namespaceCodexKey(accountKey, codexSessionId)
          : null;
        const codexPromptCacheKey = promptCacheKey
          ? await namespaceCodexKey(accountKey, promptCacheKey)
          : null;
        const onCompleted = () => {
          if (!route.operation)
            codexModelAccessFor(db).recordSuccess(attemptAccount, usageModel);
        };
        const attemptHeaders = new Headers(headers);
        const codexProxy = prepareCodexProxyRequest({
          ...(route.operation ? { operation: route.operation } : {}),
          headers: attemptHeaders,
          accessToken: attemptAccount.accessToken,
          accountId: attemptAccount.accountId,
          providerAccountId: attemptAccount.id,
          metadata:
            attemptAccount.metadata?.provider === "codex"
              ? attemptAccount.metadata
              : null,
          bodyText: requestBody,
          bodyJson: requestBodyJson,
          sessionId: codexUpstreamSessionId,
          promptCacheKey: codexPromptCacheKey,
          onTokenUsage: usageRecorder.onTokenUsage,
          onCompleted,
          onStreamEnd,
        });

        if (CODEX_WEBSOCKET_ENABLED && route.operation !== "compact") {
          const webSocketResponse = await tryProxyCodexWebSocket({
            headers: attemptHeaders,
            bodyJson: codexProxy.bodyJson,
            accountKey,
            providerAccountId: attemptAccount.id,
            sessionId: codexSessionId,
            upstreamSessionId: codexUpstreamSessionId,
            onTokenUsage: usageRecorder.onTokenUsage,
            onCompleted,
            onStreamEnd,
            onLiveLimits: (limits) =>
              recordProviderAccountLiveLimits(attemptAccount, limits),
            signal: context.req.raw.signal,
          });
          if (webSocketResponse) {
            return { response: webSocketResponse, transformResponse: null };
          }
        }

        const send = (body: BodyInit) =>
          fetchProxyUpstream({
            url: codexProxy.upstreamUrl,
            method: context.req.method,
            headers: attemptHeaders,
            body,
            signal: context.req.raw.signal,
            useCodexSseHeaderTimeout:
              readBooleanField(codexProxy.bodyJson, "stream") === true,
          });
        let body: string | Uint8Array<ArrayBuffer> | null =
          encodeCodexRequestBody(attemptHeaders, codexProxy.bodyText);
        const response = await send(body);
        if (
          typeof body === "string" ||
          !(await isCodexCompressedBodyRejection(response))
        ) {
          return { response, transformResponse: codexProxy.transformResponse };
        }

        const compressedBytes = body.byteLength;
        // Large bodies: don't keep the rejected frame alive during the retry.
        body = null;
        await response.body?.cancel().catch(() => undefined);
        const fallbackBody = encodeCodexFallbackRequestBody(
          attemptHeaders,
          codexProxy.bodyText
        );
        const retryResponse = await send(fallbackBody);
        logWarn("codex_compressed_bad_request_retry", {
          providerAccountId: attemptAccount.id,
          endpoint: route.endpoint,
          status: retryResponse.status,
          bodyBytes: Buffer.byteLength(codexProxy.bodyText),
          compressedBytes,
          retryBytes: fallbackBody.byteLength,
          retryEncoding: attemptHeaders.get("content-encoding") ?? "identity",
        });
        return {
          response: retryResponse,
          transformResponse: codexProxy.transformResponse,
        };
      };
      break;
    }

    case "claude": {
      sendAttempt = async (attemptAccount) => {
        const attemptHeaders = new Headers(headers);
        const claudeProxy = prepareClaudeProxyRequest({
          requestUrl,
          headers: attemptHeaders,
          bodyText: requestBody,
          bodyJson: requestBodyJson,
          accessToken: attemptAccount.accessToken,
          apiKeyId,
          providerAccountId: attemptAccount.id,
          metadata:
            attemptAccount.metadata?.provider === "claude"
              ? attemptAccount.metadata
              : null,
          onTokenUsage: usageRecorder.onTokenUsage,
          onStreamEnd,
        });
        const response = await fetchProxyUpstream({
          url: claudeProxy.upstreamUrl,
          method: context.req.method,
          headers: attemptHeaders,
          body: claudeProxy.bodyText,
          signal: context.req.raw.signal,
          useCodexSseHeaderTimeout: false,
        });
        return { response, transformResponse: claudeProxy.transformResponse };
      };
      break;
    }

    default: {
      usageRecorder.recordImmediate(500);
      return context.json(
        proxyErrorResponse(
          `Proxy route provider is not supported: ${route.provider}`,
          "provider_not_supported"
        ),
        500
      );
    }
  }

  const mode =
    context.req.header("x-kleis-on-limit")?.trim().toLowerCase() === "fail"
      ? "fail"
      : "wait";
  const attempted: string[] = [];
  const send = async (target: ProviderAccountRecord) => {
    providerAccountId = target.id;
    context.set("proxyLogContext", {
      provider: route.provider,
      endpoint: route.endpoint,
      providerAccountId,
    });
    const { account: served, attempt } = await sendWithAuthReplay({
      account: target,
      signal: context.req.raw.signal,
      send: sendAttempt,
      refresh: async (accountId, failedAccessToken) => {
        const refreshed = await refreshProviderAccountAfterAuthFailure(
          db,
          accountId,
          failedAccessToken,
          context.req.raw.signal
        );
        return stillAllowed(refreshed);
      },
    });
    respondedAt = Date.now();
    const errorPayload = await logUpstreamResponse(
      attempt.response,
      route,
      served.id,
      apiKeyId,
      startedAt
    );
    if (
      route.provider === "codex" &&
      !route.operation &&
      attempt.transformResponse &&
      codexModelAccessFor(db).recordDenial(
        served,
        usageModel,
        attempt.response.status,
        errorPayload
      )
    ) {
      selection.rejectFirstTurn?.();
    }
    const { response } = attempt;
    const liveLimits =
      route.provider === "codex"
        ? readCodexLiveLimits(response.headers)
        : readClaudeLiveLimits(
            response.headers,
            errorPayload,
            response.status === 429 ? "infer" : "ignore"
          );
    const limit = {
      response,
      provider: route.provider,
      model: usageModel,
      accountLabel: served.label,
      liveLimits,
      errorPayload,
      now: respondedAt,
    };
    const decision =
      attempt.transformResponse && response.status === 429
        ? classifyUsageLimit(limit)
        : null;
    recordProviderAccountLiveLimits(
      served,
      decision &&
        decision.kind !== "exhausted" &&
        liveLimits?.provider === "claude"
        ? readClaudeLiveLimits(response.headers, errorPayload, "scoped")
        : liveLimits
    );
    if (!decision) return { attempt, rewritten: null };
    if (
      decision.kind === "exhausted" &&
      route.provider === "claude" &&
      !isEventStreamResponse(response)
    ) {
      restClaudeAccount(served, usageModel, decision, respondedAt);
      if (selection.failover && !selection.forcedPrimary) {
        const generation = lookupCacheGeneration();
        const settings = (await getRoutingSettings(db)).claude;
        selection.pool = await readPool();
        const eligible = automaticAccounts(
          selection.pool,
          eligibleAccounts(selection.pool, Date.now()),
          served.id
        );
        const current = eligible.find((seat) => seat.id === served.id);
        if (
          generation === lookupCacheGeneration() &&
          settings.failover &&
          !(
            settings.forcePrimary &&
            (served.isPrimary || current?.isPrimary)
          ) &&
          (failedOver || eligible.some((seat) => seat.id !== served.id))
        ) {
          response.body?.cancel().catch(() => undefined);
          attempted.push(served.id);
          return null;
        }
      }
    }
    return {
      attempt,
      rewritten: rewriteUsageLimitResponse({ ...limit, mode }, decision),
    };
  };

  let attempt: ProxyAttempt;
  try {
    for (;;) {
      const now = Date.now();
      const next = chooseFailover(db, selection, usageModel, attempted, now);
      if (next && next.retryAt !== null) {
        if (attempted.length) recordFinal(429);
        else usageRecorder.recordImmediate(429);
        return createUsageLimitResponse({
          provider: route.provider,
          accountLabel: null,
          resetsAt: next.retryAt,
          now,
          mode,
        });
      }
      // A pool wait already counts the last refusal as the final outcome.
      if (attempted.length) usageRecorder.recordRefusal(respondedAt);
      context.req.raw.signal.throwIfAborted();
      const target = next?.account ?? account;
      failedOver = !!next;
      if (next) release = admitFailover(target.id);
      const result = await send(target);
      if (
        release &&
        (!result ||
          result.rewritten ||
          !isEventStreamResponse(result.attempt.response))
      )
        releaseFailover();
      if (!result) continue;
      if (result.rewritten) {
        recordFinal(429);
        return result.rewritten;
      }
      attempt = result.attempt;
      break;
    }
  } catch (error) {
    releaseFailover();
    if (!context.req.raw.signal.aborted) usageRecorder.recordImmediate(500);
    throw error;
  }

  let responseToClient = attempt.response;
  if (attempt.transformResponse) {
    try {
      responseToClient = await attempt.transformResponse(attempt.response);
      responseToClient.headers.delete("content-encoding");
    } catch (error) {
      releaseFailover();
      context.set("proxyLogContext", {
        ...context.get("proxyLogContext"),
        stage: "response_transform",
        upstreamStatus: attempt.response.status,
      });
      usageRecorder.recordImmediate(500);
      throw error;
    }
  }

  if (!isEventStreamResponse(responseToClient)) {
    recordFinal(attempt.response.status);
  }
  return responseToClient;
};

const routes = new Hono();
for (const route of proxyRouteTable) {
  routes.post(route.path, async (context) => proxyRequest(context, route));
}

export const proxyRoutes = routes;
