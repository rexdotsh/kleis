import { type Provider, providers } from "../db/schema";
import {
  buildProxyRoutePath,
  requireProxyProviderByCanonical,
} from "../providers/proxy-provider";
import {
  proxyEndpointRoutes,
  type CanonicalProvider,
  type ProxyEndpoint,
  type ProxyOperation,
} from "../providers/proxy-endpoints";
import { isObjectRecord } from "../utils/object";

export type ProxyRoute = {
  path: string;
  publicProvider: CanonicalProvider;
  provider: Provider;
  endpoint: ProxyEndpoint;
  operation?: ProxyOperation;
};

export type ModelScopeRoute = Pick<ProxyRoute, "publicProvider" | "provider">;

type ParsedModelRoute = {
  rawModel: string | null;
  upstreamModel: string | null;
};

export const proxyRouteTable: readonly ProxyRoute[] = proxyEndpointRoutes.map(
  (route) => ({
    path: buildProxyRoutePath(route.publicProvider, route.publicSuffix),
    publicProvider: route.publicProvider,
    provider: requireProxyProviderByCanonical(route.publicProvider)
      .internalProvider,
    endpoint: route.endpoint,
    ...(route.operation ? { operation: route.operation } : {}),
  })
);

const proxyRouteByPath = new Map<string, ProxyRoute>(
  proxyRouteTable.map((route) => [route.path, route])
);

export const resolveProxyRoute = (path: string): ProxyRoute | null =>
  proxyRouteByPath.get(path) ?? null;

export const readModelFromBody = (body: unknown): string | null => {
  if (!isObjectRecord(body) || typeof body.model !== "string") {
    return null;
  }

  const model = body.model.trim();
  return model || null;
};

export type ProxyRequestBody = {
  text: string;
  parsed: unknown | null;
  model: string | null;
};

type ProxyRequestBodyError = {
  status: 400 | 413 | 415;
  message: string;
};

const MAX_BODY_MIB = 64;
const MAX_BODY_BYTES = MAX_BODY_MIB * 1024 * 1024;
const BODY_ENCODINGS = new Set(["zstd", "gzip", "deflate"]);

class BodyTooLargeError extends Error {}

const bodyLimitMessage = (label: string) =>
  `${label} request body exceeds ${MAX_BODY_MIB} MiB`;

const limitBytes = (label: string) => {
  let total = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller): void {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        controller.error(new BodyTooLargeError(bodyLimitMessage(label)));
        return;
      }
      controller.enqueue(chunk);
    },
  });
};

const readRequestText = async (
  request: Request
): Promise<string | ProxyRequestBodyError> => {
  const encoding =
    request.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
  const plain = !encoding || encoding === "identity";
  if (plain) {
    // Bun frames fixed-length uploads, so these can use its native text reader.
    const length = request.headers.get("content-length");
    if (
      length &&
      /^\d+$/.test(length) &&
      !request.headers.has("transfer-encoding")
    ) {
      return Number(length) > MAX_BODY_BYTES
        ? { status: 413, message: bodyLimitMessage("Uncompressed") }
        : request.text();
    }
  } else if (!BODY_ENCODINGS.has(encoding)) {
    return {
      status: 415,
      message: `Unsupported request content-encoding: ${encoding}`,
    };
  }
  if (!request.body) {
    return "";
  }

  const decoded = plain
    ? request.body.pipeThrough(limitBytes("Uncompressed"))
    : request.body
        .pipeThrough(limitBytes("Compressed"))
        .pipeThrough(
          new DecompressionStream(
            encoding as CompressionFormat
          ) as ReadableWritablePair<Uint8Array, Uint8Array>
        )
        .pipeThrough(limitBytes("Decompressed"));
  try {
    return await new Response(decoded).text();
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return { status: 413, message: error.message };
    }
    if (plain) throw error;
    return {
      status: 400,
      message: `Request body is not valid ${encoding} data`,
    };
  }
};

export const readProxyRequestBody = async (
  request: Request
): Promise<ProxyRequestBody | ProxyRequestBodyError> => {
  const text = await readRequestText(request);
  if (typeof text !== "string") {
    return text;
  }
  let parsed: unknown | null = null;
  if (text.trim()) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      // The caller reports a missing model for malformed JSON.
    }
  }

  return { text, parsed, model: readModelFromBody(parsed) };
};

export const parseModelForProxyRoute = (
  model: string | null | undefined,
  route: ModelScopeRoute
): ParsedModelRoute => {
  const rawModel = model?.trim() ?? "";
  if (!rawModel) {
    return {
      rawModel: null,
      upstreamModel: null,
    };
  }

  const [prefix, ...rest] = rawModel.split("/");
  if (
    rest.length > 0 &&
    (prefix === route.publicProvider || prefix === route.provider)
  ) {
    const upstreamModel = rest.join("/").trim();
    if (!upstreamModel) {
      return {
        rawModel,
        upstreamModel: rawModel,
      };
    }

    return {
      rawModel,
      upstreamModel,
    };
  }

  return {
    rawModel,
    upstreamModel: rawModel,
  };
};

export const modelScopeCandidates = (
  parsedModel: ParsedModelRoute,
  route: ModelScopeRoute
): string[] => {
  const candidates = new Set<string>();
  const rawModel = parsedModel.rawModel;
  const rawParts = rawModel?.split("/") ?? [];
  const rawPrefix = rawParts[0] ?? "";
  const rawHasPrefix = rawParts.length > 1;
  const rawMatchesRoutePrefix =
    rawPrefix === route.publicProvider || rawPrefix === route.provider;
  const allowRawCandidates = !rawHasPrefix || rawMatchesRoutePrefix;

  if (rawModel && allowRawCandidates) {
    candidates.add(rawModel);
  }

  if (parsedModel.upstreamModel && allowRawCandidates) {
    candidates.add(parsedModel.upstreamModel);
    candidates.add(`${route.publicProvider}/${parsedModel.upstreamModel}`);
    candidates.add(`${route.provider}/${parsedModel.upstreamModel}`);
  }

  return Array.from(candidates);
};

export const isModelInScope = (input: {
  model: string | null | undefined;
  route: ModelScopeRoute;
  modelScopes: readonly string[] | null | undefined;
}): boolean => {
  const modelScopes = input.modelScopes;
  if (!modelScopes?.length) {
    return true;
  }

  const parsedModel = parseModelForProxyRoute(input.model, input.route);
  const candidates = modelScopeCandidates(parsedModel, input.route);
  return candidates.some((candidate) => modelScopes.includes(candidate));
};

// The models a key can request from each provider it can reach, without their
// prefix; null is every model. Each scoped model is tried on the provider's own
// route, so "openai/…" never reaches Claude.
export const reachableModels = ({
  providerScopes,
  modelScopes,
}: {
  providerScopes: readonly Provider[] | null;
  modelScopes: readonly string[] | null;
}): Partial<Record<Provider, string[] | null>> => {
  const reachable: Partial<Record<Provider, string[] | null>> = {};
  for (const provider of providers) {
    if (providerScopes?.length && !providerScopes.includes(provider)) continue;
    if (!modelScopes?.length) {
      reachable[provider] = null;
      continue;
    }
    const routes = proxyRouteTable.filter(
      (route) => route.provider === provider
    );
    const models = modelScopes.flatMap((model) => {
      const route = routes.find((candidate) =>
        isModelInScope({ model, route: candidate, modelScopes })
      );
      return (
        (route && parseModelForProxyRoute(model, route).upstreamModel) ?? []
      );
    });
    if (models.length) reachable[provider] = models;
  }
  return reachable;
};
