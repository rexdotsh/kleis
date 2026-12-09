import type { Provider } from "../../db/schema";
import { isModelInScope } from "../../http/proxy-routing";
import { proxyProviderMappings } from "../../providers/proxy-provider";
import { readResponseJson } from "../../utils/response-json";
import { normalizeStringList } from "../../utils/string-list";
import {
  getObjectProperty,
  isObjectRecord,
  type JsonObject,
} from "../../utils/object";

type ModelsDevRegistry = JsonObject;

type ApiKeyScopes = {
  providerScopes: readonly string[] | null;
  modelScopes: readonly string[] | null;
};

type BuildProxyModelsRegistryInput = {
  upstreamRegistry: ModelsDevRegistry;
  baseOrigin: string;
  configuredProviders: readonly Provider[];
  apiKeyScopes?: ApiKeyScopes;
};

type ProxyMapping = (typeof proxyProviderMappings)[number];

const KLEIS_PROVIDER_ID = "kleis";
const KLEIS_PROVIDER_NAME = "Kleis";
const PROXY_API_KEY_ENV = "KLEIS_API_KEY";
const MODELS_DEV_URL = "https://models.dev/api.json";
const MODELS_DEV_CACHE_TTL_MS = 5 * 60 * 1000;
// Match OpenCode's ChatGPT OAuth model gate: Codex rejects gpt-5.5 and older
// models, including gpt-5.3-codex-spark, for ChatGPT accounts.
// https://github.com/anomalyco/opencode/blob/8bb7fab26e593d3fdb69226f667221e666c4d006/packages/core/src/plugin/provider/openai.ts#L28-L29
const CODEX_DISALLOWED_OPENAI_MODEL_IDS = new Set(["gpt-5.6"]);
const CODEX_DYNAMIC_GPT_VERSION_THRESHOLD = { major: 5, minor: 5 };

const parseRegistry = (value: unknown): ModelsDevRegistry => {
  if (!isObjectRecord(value)) {
    throw new Error("models.dev payload is not an object");
  }

  return value;
};

let cachedModelsDevRegistry: ModelsDevRegistry | null = null;
let cachedModelsDevRegistryExpiresAt = 0;
let inFlightModelsDevRegistryRequest: Promise<ModelsDevRegistry> | null = null;

const fetchModelsDevRegistryFromUpstream =
  async (): Promise<ModelsDevRegistry> => {
    const response = await fetch(MODELS_DEV_URL, {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
      headers: {
        accept: "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(
        `models.dev request failed with status ${response.status}`
      );
    }

    return parseRegistry(
      await readResponseJson(response, "models.dev response")
    );
  };

export const fetchModelsDevRegistry = async (options?: {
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
    inFlightModelsDevRegistryRequest = fetchModelsDevRegistryFromUpstream()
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

const normalizeOrigin = (value: string): string => value.replace(/\/+$/u, "");

const cloneJsonValue = <T>(value: T): T => {
  if (typeof structuredClone === "function") {
    return structuredClone(value);
  }

  return JSON.parse(JSON.stringify(value)) as T;
};

const isModelSupportedByProxyProvider = (
  internalProvider: ProxyMapping["internalProvider"],
  modelId: string
): boolean => {
  if (internalProvider !== "codex") {
    return true;
  }

  const normalizedModelId = modelId.toLowerCase();
  if (CODEX_DISALLOWED_OPENAI_MODEL_IDS.has(normalizedModelId)) {
    return false;
  }

  const gptVersion = normalizedModelId.match(/^gpt-(\d+)(?:\.(\d+))?/u);
  if (!gptVersion) {
    return false;
  }

  const major = Number(gptVersion[1]);
  const minor = Number(gptVersion[2] ?? 0);
  return (
    major > CODEX_DYNAMIC_GPT_VERSION_THRESHOLD.major ||
    (major === CODEX_DYNAMIC_GPT_VERSION_THRESHOLD.major &&
      minor > CODEX_DYNAMIC_GPT_VERSION_THRESHOLD.minor)
  );
};

// OpenCode turns models.dev experimental modes into separate `<model>-<mode>`
// models and disables pro reasoning mode for ChatGPT OAuth accounts.
// https://github.com/anomalyco/opencode/blob/4617210822/packages/core/src/plugin/provider/openai.ts#L279-L282
const removeProReasoningModes = (model: JsonObject): void => {
  const modes = getObjectProperty(
    getObjectProperty(model, "experimental"),
    "modes"
  );
  if (!modes) {
    return;
  }

  for (const [mode, options] of Object.entries(modes)) {
    const body = getObjectProperty(
      getObjectProperty(options, "provider"),
      "body"
    );
    if (getObjectProperty(body, "reasoning")?.mode === "pro") {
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
        !isModelSupportedByProxyProvider(mapping.internalProvider, modelId) ||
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
        removeProReasoningModes(model);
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
