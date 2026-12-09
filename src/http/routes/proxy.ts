import { Hono, type Context } from "hono";

import { db } from "../../db";
import {
  buildRequestUsageRow,
  buildTokenUsageRow,
  MISSING_PROVIDER_ACCOUNT_ID,
} from "../../db/repositories/request-usage";
import type { ProviderAccountRecord } from "../../db/repositories/provider-accounts";
import type { Provider } from "../../db/schema";
import { isKnownModelId } from "../../domain/models/models-dev";
import { recordProviderAccountLiveLimits } from "../../domain/providers/provider-account-tracking";
import {
  findPinnedProviderAccounts,
  getRoutableProviderAccount,
  ProviderAccountNeedsReauthorizationError,
  refreshProviderAccountAfterAuthFailure,
} from "../../domain/providers/provider-service";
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
import {
  readUpstreamErrorLogFields,
  readUpstreamErrorPayload,
} from "../../providers/proxies/upstream-error";
import {
  rewriteUsageLimitResponse,
  type LimitResponseMode,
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
import { hashLogId, logWarn } from "../../utils/log";
import { sendWithAuthReplay } from "../auth-replay";
import { createUpstreamProxyHeaders } from "../proxy-headers";
import { createFailureLogger } from "../upstream-failure-log";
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
const failureLogger = createFailureLogger();

// Model IDs are client input, so only ones Kleis serves are logged.
const modelLogLabel = (provider: Provider, model: string): string | null =>
  !model ? null : isKnownModelId(provider, model) ? model : "other";

const logUpstreamFailure = (input: {
  route: ProxyRoute;
  model: string;
  apiKeyId: string;
  providerAccountId: string;
  response: Response;
  payload: unknown;
  startedAt: number;
  limitOutcome: LimitResponseMode | "passthrough" | undefined;
}): void => {
  const { status, headers } = input.response;
  failureLogger.log(
    "proxy_upstream_response_failed",
    status >= 500 ? "error" : status === 429 ? "info" : "warn",
    {
      provider: input.route.provider,
      endpoint: input.route.endpoint,
      model: modelLogLabel(input.route.provider, input.model),
      status,
      ...readUpstreamErrorLogFields(input.payload),
      providerAccountIdHash: hashLogId(input.providerAccountId),
      apiKeyIdHash: hashLogId(input.apiKeyId),
      requestIdHash: hashLogId(
        headers.get("x-request-id") ?? headers.get("request-id")
      ),
      elapsedMs: Date.now() - input.startedAt,
      limitOutcome: input.limitOutcome,
    }
  );
};

const logAccountUnavailable = (input: {
  route: ProxyRoute;
  model: string;
  apiKeyId: string;
  status: number;
  errorType: string;
}): void => {
  failureLogger.log(
    "proxy_account_unavailable",
    input.status >= 500 ? "warn" : "info",
    {
      provider: input.route.provider,
      endpoint: input.route.endpoint,
      model: modelLogLabel(input.route.provider, input.model),
      status: input.status,
      errorType: input.errorType,
      errorCode: null,
      apiKeyIdHash: hashLogId(input.apiKeyId),
    }
  );
};

export const flushProxyUsage = (): Promise<void> => usageBuffer.flush();

export const readPromptCacheMissTotals = () => promptCacheTracker.missTotals();

export const flushProxyFailureLogs = (): Promise<void> =>
  Promise.resolve(failureLogger.flush());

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
  let requestOccurredAt = 0;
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

  const recordTokenCounters = (
    tokenUsage: TokenUsage,
    occurredAt: number
  ): void => {
    usageBuffer.add(
      buildTokenUsageRow({
        apiKeyId: input.apiKeyId,
        providerAccountId: input.getProviderAccountId(),
        provider: input.route.provider,
        endpoint: input.route.endpoint,
        model: input.model,
        occurredAt,
        tokenUsage,
      })
    );
  };

  return {
    onTokenUsage(tokenUsage: TokenUsage): void {
      if (!isTokenUsagePopulated(tokenUsage)) {
        return;
      }

      let usage = tokenUsage;
      if (promptCache) {
        const miss = promptCacheTracker.observe(promptCache, {
          providerAccountId: input.getProviderAccountId(),
          usage,
        });
        promptCache = null;
        if (miss?.isMain) {
          usage = { ...usage, cacheRepaidTokens: miss.repaidTokens };
        }
      }
      latestTokenUsage = usage;
      if (!requestPersisted) {
        return;
      }

      recordTokenCounters(usage, requestOccurredAt || Date.now());
    },
    recordImmediate(statusCode: number): void {
      requestOccurredAt = Date.now();
      requestPersisted = true;
      recordRequestCounters(statusCode, requestOccurredAt, "proxy");
    },
    recordFinal(statusCode: number, occurredAt = Date.now()): void {
      requestOccurredAt = occurredAt;
      recordRequestCounters(
        statusCode,
        requestOccurredAt,
        "upstream",
        latestTokenUsage
      );
      requestPersisted = true;
    },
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
  const accountScopeIds = context.get("proxyApiKeyAccountScopeIds");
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

  const now = Date.now();
  let account: Awaited<ReturnType<typeof getRoutableProviderAccount>>;
  try {
    account = await getRoutableProviderAccount(db, route.provider, now, {
      allowedAccountIds: accountScopeIds,
    });
  } catch (error) {
    const reauthorize =
      error instanceof ProviderAccountNeedsReauthorizationError;
    const errorType = reauthorize
      ? "account_reauthorization_required"
      : "token_refresh_failed";
    usageRecorder.recordImmediate(502);
    logAccountUnavailable({
      route,
      model: usageModel,
      apiKeyId,
      status: 502,
      errorType,
    });
    return context.json(
      proxyErrorResponse(
        reauthorize
          ? error.message
          : `Failed to refresh ${route.provider} account token`,
        errorType
      ),
      502
    );
  }

  if (!account) {
    const isAccountScoped =
      (await findPinnedProviderAccounts(db, route.provider, accountScopeIds))
        .length > 0;
    const status = isAccountScoped ? 403 : 400;
    const errorType = isAccountScoped
      ? "account_scope_missing"
      : "account_missing";
    usageRecorder.recordImmediate(status);
    logAccountUnavailable({
      route,
      model: usageModel,
      apiKeyId,
      status,
      errorType,
    });
    return context.json(
      proxyErrorResponse(
        isAccountScoped
          ? `No scoped ${route.provider} account is configured for this API key`
          : `No primary ${route.provider} account is configured`,
        errorType
      ),
      status
    );
  }

  providerAccountId = account.id;
  context.set("proxyLogContext", {
    provider: route.provider,
    endpoint: route.endpoint,
    providerAccountIdHash: hashLogId(providerAccountId),
  });

  const headers = createUpstreamProxyHeaders(context.req.raw.headers);
  let sendAttempt: (account: ProviderAccountRecord) => Promise<ProxyAttempt>;
  let respondedAt = 0;
  const onStreamEnd = (statusCode: number): void =>
    usageRecorder.recordFinal(statusCode, respondedAt);

  switch (route.provider) {
    case "codex": {
      const accountKey = `${apiKeyId}:${account.id}`;
      const codexSessionId = readCodexSessionId(requestBodyJson, headers);
      const codexUpstreamSessionId = codexSessionId
        ? await namespaceCodexKey(accountKey, codexSessionId)
        : null;
      const promptCacheKey = readCodexPromptCacheKey(requestBodyJson);
      const codexPromptCacheKey = promptCacheKey
        ? await namespaceCodexKey(accountKey, promptCacheKey)
        : null;
      sendAttempt = async (attemptAccount) => {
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
          onStreamEnd,
        });

        if (CODEX_WEBSOCKET_ENABLED && route.operation !== "compact") {
          const webSocketResponse = await tryProxyCodexWebSocket({
            headers: attemptHeaders,
            bodyJson: codexProxy.bodyJson,
            accountKey: `${apiKeyId}:${attemptAccount.id}`,
            providerAccountId: attemptAccount.id,
            sessionId: codexSessionId,
            upstreamSessionId: codexUpstreamSessionId,
            onTokenUsage: usageRecorder.onTokenUsage,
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
          providerAccountIdHash: hashLogId(attemptAccount.id),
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

  let result: { account: ProviderAccountRecord; attempt: ProxyAttempt };
  try {
    result = await sendWithAuthReplay({
      account,
      signal: context.req.raw.signal,
      send: sendAttempt,
      refresh: (accountId, failedAccessToken) =>
        refreshProviderAccountAfterAuthFailure(
          db,
          accountId,
          failedAccessToken,
          context.req.raw.signal
        ),
    });
  } catch (error) {
    if (!context.req.raw.signal.aborted) {
      usageRecorder.recordImmediate(500);
    }
    throw error;
  }
  account = result.account;
  respondedAt = Date.now();
  const { attempt } = result;
  const errorPayload = attempt.response.ok
    ? null
    : await readUpstreamErrorPayload(attempt.response);
  const liveLimits =
    route.provider === "codex"
      ? readCodexLiveLimits(attempt.response.headers)
      : readClaudeLiveLimits(attempt.response.headers);
  recordProviderAccountLiveLimits(account, liveLimits);

  const limitMode: LimitResponseMode =
    context.req.header("x-kleis-on-limit")?.trim().toLowerCase() === "fail"
      ? "fail"
      : "wait";
  const usageLimitResponse = attempt.transformResponse
    ? rewriteUsageLimitResponse({
        response: attempt.response,
        provider: route.provider,
        accountLabel: account.label,
        liveLimits,
        errorPayload,
        now: respondedAt,
        mode: limitMode,
      })
    : null;
  if (!attempt.response.ok) {
    logUpstreamFailure({
      route,
      model: usageModel,
      apiKeyId,
      providerAccountId: account.id,
      response: attempt.response,
      payload: errorPayload,
      startedAt,
      limitOutcome:
        attempt.response.status !== 429
          ? undefined
          : usageLimitResponse
            ? limitMode
            : "passthrough",
    });
  }
  if (usageLimitResponse) {
    usageRecorder.recordFinal(attempt.response.status);
    return usageLimitResponse;
  }

  let responseToClient = attempt.response;
  if (attempt.transformResponse) {
    try {
      responseToClient = await attempt.transformResponse(attempt.response);
      responseToClient.headers.delete("content-encoding");
    } catch (error) {
      context.set("proxyLogContext", {
        ...context.get("proxyLogContext"),
        stage: "response_transform",
        upstreamStatus: attempt.response.status,
      });
      usageRecorder.recordImmediate(500);
      throw error;
    }
  }

  if (!attempt.transformResponse || !isEventStreamResponse(responseToClient)) {
    usageRecorder.recordFinal(attempt.response.status);
  }
  return responseToClient;
};

const routes = new Hono();
for (const route of proxyRouteTable) {
  routes.post(route.path, async (context) => proxyRequest(context, route));
}

export const proxyRoutes = routes;
