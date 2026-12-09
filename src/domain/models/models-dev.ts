import type { Provider } from "../../db/schema";
import { isModelInScope } from "../../http/proxy-routing";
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

// Kleis proxies only chat models. OpenCode treats an empty list as missing.
// https://github.com/anomalyco/opencode/blob/v2.5.0/packages/core/src/models-dev.ts#L223-L232
const parseCodexModelIds = (
  provider: JsonObject
): ReadonlySet<string> | null => {
  const ids = new Set<string>();
  for (const [id, model] of Object.entries(
    getObjectProperty(provider, "models") ?? {}
  )) {
    if (!isObjectRecord(model) || model.type !== "chat") {
      continue;
    }

    ids.add(id);
    for (const mode of Object.keys(
      getObjectProperty(getObjectProperty(model, "experimental"), "modes") ?? {}
    )) {
      ids.add(`${id}-${mode}`);
    }
  }

  return ids.size > 0 ? ids : null;
};

let cachedModelsDevCatalog: ModelsDevCatalog | null = null;
let cachedModelsDevCatalogExpiresAt = 0;
let inFlightModelsDevCatalogRequest: Promise<ModelsDevCatalog> | null = null;

const fetchCodexModelIds = async (): Promise<ReadonlySet<string> | null> => {
  try {
    return parseCodexModelIds(await fetchModelsDevJson(MODELS_DEV_CODEX_URL));
  } catch (error) {
    logWarn("models_dev_codex_list_fetch_failed", errorLogFields(error));
    return null;
  }
};

const fetchModelsDevCatalogFromUpstream =
  async (): Promise<ModelsDevCatalog> => {
    const [registry, codexModelIds] = await Promise.all([
      fetchModelsDevJson(MODELS_DEV_URL),
      fetchCodexModelIds(),
    ]);
    return {
      registry,
      codexModelIds:
        codexModelIds ?? cachedModelsDevCatalog?.codexModelIds ?? null,
    };
  };

export const fetchModelsDevCatalog = async (options?: {
  forceRefresh?: boolean;
}): Promise<ModelsDevCatalog> => {
  if (options?.forceRefresh) {
    cachedModelsDevCatalogExpiresAt = 0;
  }

  const now = Date.now();
  if (cachedModelsDevCatalog && now < cachedModelsDevCatalogExpiresAt) {
    return cachedModelsDevCatalog;
  }

  if (!inFlightModelsDevCatalogRequest) {
    inFlightModelsDevCatalogRequest = fetchModelsDevCatalogFromUpstream()
      .then((catalog) => {
        cachedModelsDevCatalog = catalog;
        cachedModelsDevCatalogExpiresAt = Date.now() + MODELS_DEV_CACHE_TTL_MS;
        return catalog;
      })
      .finally(() => {
        inFlightModelsDevCatalogRequest = null;
      });
  }

  try {
    return await inFlightModelsDevCatalogRequest;
  } catch (error) {
    if (cachedModelsDevCatalog) {
      return cachedModelsDevCatalog;
    }

    throw error;
  }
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
