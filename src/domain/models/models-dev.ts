import type { Provider } from "../../db/schema";
import { isModelInScope } from "../../http/proxy-routing";
import { CLAUDE_CODE_MODEL_IDS } from "../../providers/constants";
import { proxyProviderMappings } from "../../providers/proxy-provider";
import { errorLogFields, logWarn } from "../../utils/log";
import { readResponseJson } from "../../utils/response-json";
import { normalizeStringList } from "../../utils/string-list";
import {
  getObjectProperty,
  isObjectRecord,
  type JsonObject,
} from "../../utils/object";

type ModelsDevRegistry = JsonObject;

export type ModelsDevCatalog = {
  registry: ModelsDevRegistry;
  // `<model>` and `<model>-<mode>` IDs ChatGPT accounts get through Codex, or
  // null when models.dev's list is unavailable.
  codexModelIds: ReadonlySet<string> | null;
};

type ApiKeyScopes = {
  providerScopes: readonly string[] | null;
  modelScopes: readonly string[] | null;
};

type BuildProxyModelsRegistryInput = {
  upstreamRegistry: ModelsDevRegistry;
  codexModelIds?: ReadonlySet<string> | null;
  baseOrigin: string;
  configuredProviders: readonly Provider[];
  apiKeyScopes?: ApiKeyScopes;
};

type ProxyMapping = (typeof proxyProviderMappings)[number];

const KLEIS_PROVIDER_ID = "kleis";
const KLEIS_PROVIDER_NAME = "Kleis";
const PROXY_API_KEY_ENV = "KLEIS_API_KEY";
const MODELS_DEV_URL = "https://models.dev/api.json";
// The ChatGPT plan model list that OpenCode gates ChatGPT OAuth models with.
// models.dev serves it only on its v2 API.
// https://github.com/anomalyco/opencode/blob/v2.5.0/packages/core/src/plugin/provider/openai.ts#L271-L302
const MODELS_DEV_CODEX_URL =
  "https://models.dev/experimental/v2.0/providers/openai-codex.json";
const MODELS_DEV_CACHE_TTL_MS = 5 * 60 * 1000;
// Without the list, offer the models Codex's models.json lists for ChatGPT
// accounts, `gpt-<version>-<family>` from GPT-5.6 on, and only the speed modes
// OpenCode offers them. Bare IDs like gpt-5.6 and -healthcare variants are
// API-only.
const CODEX_FALLBACK_MODEL_ID_PATTERN = /^gpt-[\d.]+-[a-z]+$/u;
const CODEX_FALLBACK_MODES = new Set(["fast", "ultrafast"]);

const fetchModelsDevJson = async (url: string): Promise<JsonObject> => {
  const response = await fetch(url, {
    method: "GET",
    signal: AbortSignal.timeout(10_000),
    headers: {
      accept: "application/json",
    },
  });

  if (!response.ok) {
    throw new Error(`models.dev request failed with status ${response.status}`);
  }

  const value = await readResponseJson(response, "models.dev response");
  if (!isObjectRecord(value)) {
    throw new Error("models.dev payload is not an object");
  }

  return value;
};

// Like OpenCode, rejects the whole list when an entry is malformed and treats
// an empty list as missing. Kleis proxies only chat models.
// https://github.com/anomalyco/opencode/blob/v2.5.0/packages/core/src/models-dev.ts#L177-L188
const parseCodexModelIds = (
  provider: JsonObject
): ReadonlySet<string> | null => {
  const models = getObjectProperty(provider, "models");
  if (!models) {
    return null;
  }

  const ids = new Set<string>();
  for (const model of Object.values(models)) {
    if (!isObjectRecord(model) || typeof model.id !== "string" || !model.id) {
      return null;
    }
    const { experimental } = model;
    if (experimental !== undefined && !isObjectRecord(experimental)) {
      return null;
    }
    const modes = experimental?.modes;
    if (modes !== undefined && !isObjectRecord(modes)) {
      return null;
    }
    if (model.type !== "chat") {
      continue;
    }

    ids.add(model.id);
    for (const mode of Object.keys(modes ?? {})) {
      ids.add(`${model.id}-${mode}`);
    }
  }

  return ids.size > 0 ? ids : null;
};

let cachedModelsDevRegistry: ModelsDevRegistry | null = null;
let cachedModelsDevRegistryExpiresAt = 0;
let inFlightModelsDevRegistryRequest: Promise<ModelsDevRegistry> | null = null;

const fetchModelsDevRegistry = async (options?: {
  forceRefresh?: boolean;
}): Promise<ModelsDevRegistry> => {
  if (options?.forceRefresh) {
    cachedModelsDevRegistryExpiresAt = 0;
  }

  const now = Date.now();
  if (cachedModelsDevRegistry && now < cachedModelsDevRegistryExpiresAt) {
    return cachedModelsDevRegistry;
  }

  if (!inFlightModelsDevRegistryRequest) {
    inFlightModelsDevRegistryRequest = fetchModelsDevJson(MODELS_DEV_URL)
      .then((registry) => {
        cachedModelsDevRegistry = registry;
        cachedModelsDevRegistryExpiresAt = Date.now() + MODELS_DEV_CACHE_TTL_MS;
        return registry;
      })
      .finally(() => {
        inFlightModelsDevRegistryRequest = null;
      });
  }

  try {
    return await inFlightModelsDevRegistryRequest;
  } catch (error) {
    if (cachedModelsDevRegistry) {
      return cachedModelsDevRegistry;
    }

    throw error;
  }
};

let codexModelIds: ReadonlySet<string> | null = null;
let codexModelIdsExpiresAt = 0;
let inFlightCodexModelIdsRefresh: Promise<void> | null = null;

// Catalog requests never wait for this: they use the last good list, or the
// fallback rule until one arrives. Resolves when the refresh in flight ends.
export const refreshCodexModelIds = (force = false): Promise<void> => {
  if (force) {
    codexModelIdsExpiresAt = 0;
  }
  if (!inFlightCodexModelIdsRefresh && Date.now() >= codexModelIdsExpiresAt) {
    inFlightCodexModelIdsRefresh = fetchModelsDevJson(MODELS_DEV_CODEX_URL)
      .then((provider) => {
        const ids = parseCodexModelIds(provider);
        if (!ids) {
          throw new Error("models.dev openai-codex list is malformed or empty");
        }
        // Keeping the same set keeps the catalogs built from it cached.
        const current = codexModelIds;
        if (
          current?.size !== ids.size ||
          [...ids].some((id) => !current.has(id))
        ) {
          codexModelIds = ids;
        }
      })
      .catch((error: unknown) => {
        logWarn("models_dev_codex_list_refresh_failed", errorLogFields(error));
      })
      .finally(() => {
        codexModelIdsExpiresAt = Date.now() + MODELS_DEV_CACHE_TTL_MS;
        inFlightCodexModelIdsRefresh = null;
      });
  }

  return inFlightCodexModelIdsRefresh ?? Promise.resolve();
};

let cachedModelsDevCatalog: ModelsDevCatalog | null = null;

export const fetchModelsDevCatalog = async (options?: {
  forceRefresh?: boolean;
}): Promise<ModelsDevCatalog> => {
  refreshCodexModelIds(options?.forceRefresh).catch(() => undefined);
  const registry = await fetchModelsDevRegistry(options);
  // A new object whenever either part changes, so callers can cache by it.
  if (
    cachedModelsDevCatalog?.registry !== registry ||
    cachedModelsDevCatalog.codexModelIds !== codexModelIds
  ) {
    cachedModelsDevCatalog = { registry, codexModelIds };
  }

  return cachedModelsDevCatalog;
};

const normalizeOrigin = (value: string): string => value.replace(/\/+$/u, "");

const cloneJsonValue = <T>(value: T): T => {
  if (typeof structuredClone === "function") {
    return structuredClone(value);
  }

  return JSON.parse(JSON.stringify(value)) as T;
};

const isModelSupportedByProxyProvider = (
  internalProvider: ProxyMapping["internalProvider"],
  modelId: string,
  codexModelIds: ReadonlySet<string> | null
): boolean => {
  if (internalProvider !== "codex") {
    return true;
  }
  if (codexModelIds) {
    return codexModelIds.has(modelId);
  }

  const version = parseGptVersion(modelId);
  return (
    version !== null &&
    CODEX_FALLBACK_MODEL_ID_PATTERN.test(modelId) &&
    isVersionAtLeast(version, 5, 6)
  );
};

const hasCatalogModel = (provider: Provider, modelId: string): boolean => {
  const mapping = proxyProviderMappings.find(
    (entry) => entry.internalProvider === provider
  );
  const models = getObjectProperty(
    getObjectProperty(
      cachedModelsDevRegistry,
      mapping?.canonicalProvider ?? ""
    ),
    "models"
  );
  return models !== null && Object.hasOwn(models, modelId);
};

// Whether Kleis serves this model, by the last models.dev catalog it fetched
// and Claude Code's model table. Claude IDs may carry a date suffix.
const isKnownModelId = (provider: Provider, modelId: string): boolean => {
  if (provider === "codex") {
    return (
      codexModelIds?.has(modelId) === true ||
      (hasCatalogModel(provider, modelId) &&
        isModelSupportedByProxyProvider(provider, modelId, codexModelIds))
    );
  }
  const baseId = modelId.replace(/-\d{8}$/u, "");
  return (
    CLAUDE_CODE_MODEL_IDS.has(baseId) ||
    hasCatalogModel(provider, modelId) ||
    hasCatalogModel(provider, baseId)
  );
};

// Model IDs are client input, so logs name only the ones Kleis serves.
export const modelLogLabel = (
  provider: Provider,
  model: string
): string | null =>
  !model ? null : isKnownModelId(provider, model) ? model : "other";

// OpenCode offers each models.dev experimental mode as a `<model>-<mode>` model.
const removeUnsupportedCodexModes = (
  model: JsonObject,
  modelId: string,
  codexModelIds: ReadonlySet<string> | null
): void => {
  const modes = getObjectProperty(
    getObjectProperty(model, "experimental"),
    "modes"
  );
  if (!modes) {
    return;
  }

  for (const mode of Object.keys(modes)) {
    const supported = codexModelIds
      ? codexModelIds.has(`${modelId}-${mode}`)
      : CODEX_FALLBACK_MODES.has(mode);
    if (!supported) {
      delete modes[mode];
    }
  }
};

type GptVersion = { major: number; minor: number };

const parseGptVersion = (modelId: string): GptVersion | null => {
  const match = /^gpt-(\d+)(?:\.(\d+))?/u.exec(modelId);
  return match
    ? { major: Number(match[1]), minor: Number(match[2] ?? 0) }
    : null;
};

const isVersionAtLeast = (version: GptVersion, major: number, minor: number) =>
  version.major > major || (version.major === major && version.minor >= minor);

// ChatGPT plans cap the input window at 500k from gpt-6.1 on and 272k before
// it, and at 272k for astra models in every version. OpenCode only ever lowers
// models.dev's window and adds the output limit to get the context window.
// Matches Codex's models.json context_window.
// https://github.com/anomalyco/opencode/blob/v2.5.0/packages/core/src/plugin/provider/openai-context-caps.ts
const CODEX_LEGACY_INPUT_LIMIT = 272_000;
const CODEX_INPUT_LIMIT = 500_000;

const getCodexInputLimit = (modelId: string): number => {
  const version = parseGptVersion(modelId);
  if (!version) {
    return CODEX_INPUT_LIMIT;
  }

  return !modelId.includes("-astra") && isVersionAtLeast(version, 6, 1)
    ? CODEX_INPUT_LIMIT
    : CODEX_LEGACY_INPUT_LIMIT;
};

const applyCodexLimits = (model: JsonObject, modelId: string): void => {
  const limit = getObjectProperty(model, "limit") ?? {};
  const input = getCodexInputLimit(modelId);
  const upstreamInput = limit.input || limit.context;
  if (typeof upstreamInput === "number" && upstreamInput <= input) {
    return;
  }

  const output = typeof limit.output === "number" ? limit.output : 0;
  model.limit = { ...limit, input, context: input + output };
};

const mergeKleisProviderModels = (input: {
  upstreamRegistry: ModelsDevRegistry;
  codexModelIds: ReadonlySet<string> | null;
  baseOrigin: string;
  mappings: readonly ProxyMapping[];
  modelScopes: readonly string[] | null;
}): JsonObject => {
  const models: JsonObject = {};

  for (const mapping of input.mappings) {
    const sourceProvider = getObjectProperty(
      input.upstreamRegistry,
      mapping.canonicalProvider
    );
    if (!sourceProvider) {
      continue;
    }

    const route = {
      publicProvider: mapping.canonicalProvider,
      provider: mapping.internalProvider,
    };
    for (const [modelId, modelValue] of Object.entries(
      getObjectProperty(sourceProvider, "models") ?? {}
    )) {
      if (
        !isModelSupportedByProxyProvider(
          mapping.internalProvider,
          modelId,
          input.codexModelIds
        ) ||
        !isModelInScope({
          model: modelId,
          route,
          modelScopes: input.modelScopes,
        })
      ) {
        continue;
      }

      // The SDK detects GPT reasoning from unprefixed IDs; other providers
      // stay prefixed to avoid collisions with same-named OpenAI models.
      const proxyModelId =
        mapping.internalProvider === "codex"
          ? modelId
          : `${mapping.canonicalProvider}/${modelId}`;
      if (!isObjectRecord(modelValue)) {
        models[proxyModelId] = modelValue;
        continue;
      }

      const model = cloneJsonValue(modelValue);
      if (mapping.internalProvider === "codex") {
        applyCodexLimits(model, modelId);
        removeUnsupportedCodexModes(model, modelId, input.codexModelIds);
      }
      model.id = proxyModelId;
      model.name =
        typeof model.name === "string" && model.name.trim()
          ? model.name
          : modelId;
      model.provider = {
        ...getObjectProperty(model, "provider"),
        api: `${input.baseOrigin}${mapping.routeBasePath}`,
        npm: mapping.npm,
      };
      models[proxyModelId] = model;
    }
  }

  return models;
};

export const buildProxyModelsRegistry = (
  input: BuildProxyModelsRegistryInput
): ModelsDevRegistry => {
  const providerScopes = normalizeStringList(
    input.apiKeyScopes?.providerScopes
  );
  const modelScopes = normalizeStringList(input.apiKeyScopes?.modelScopes);
  const mappings = proxyProviderMappings.filter(
    (mapping) =>
      input.configuredProviders.includes(mapping.internalProvider) &&
      (!providerScopes || providerScopes.includes(mapping.internalProvider))
  );
  const registry = cloneJsonValue(input.upstreamRegistry);
  const generatedModels = mergeKleisProviderModels({
    upstreamRegistry: input.upstreamRegistry,
    codexModelIds: input.codexModelIds ?? null,
    baseOrigin: normalizeOrigin(input.baseOrigin),
    mappings,
    modelScopes,
  });
  // OpenCode 2.2+ drops providers without a string `npm`; each model's own
  // provider.npm still decides the SDK.
  const generatedProvider = {
    id: KLEIS_PROVIDER_ID,
    name: KLEIS_PROVIDER_NAME,
    npm: "@ai-sdk/openai-compatible",
    env: [PROXY_API_KEY_ENV],
    models: generatedModels,
  };
  const existingProvider = getObjectProperty(registry, KLEIS_PROVIDER_ID);

  if (!existingProvider) {
    registry[KLEIS_PROVIDER_ID] = generatedProvider;
    return registry;
  }

  const existingModels = getObjectProperty(existingProvider, "models") ?? {};
  const existingEnv = Array.isArray(existingProvider.env)
    ? existingProvider.env.filter(
        (entry): entry is string =>
          typeof entry === "string" && entry.trim().length > 0
      )
    : [];

  if (!existingEnv.includes(PROXY_API_KEY_ENV)) {
    existingEnv.push(PROXY_API_KEY_ENV);
  }

  registry[KLEIS_PROVIDER_ID] = {
    ...generatedProvider,
    ...cloneJsonValue(existingProvider),
    env: existingEnv,
    models: {
      ...cloneJsonValue(generatedModels),
      ...cloneJsonValue(existingModels),
    },
  };
  return registry;
};
