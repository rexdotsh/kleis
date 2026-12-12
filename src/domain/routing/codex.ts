import { z } from "zod";

import type { ProviderAccountRecord } from "../../db/repositories/provider-accounts";
import type { Binding } from "../../db/repositories/conversation-bindings";
import type { ConversationRequest } from "../providers/conversation-request";
import type {
  ProxyEndpoint,
  ProxyOperation,
} from "../../providers/proxy-endpoints";
import { isObjectRecord } from "../../utils/object";

// Stop at the first nonportable item, even in very long histories.
const textOrList = (item: z.ZodType) =>
  z.custom((value) =>
    typeof value === "string"
      ? value.length > 0
      : Array.isArray(value) &&
        value.length > 0 &&
        value.every((part) => item.safeParse(part).success)
  );

const message = z.strictObject({
  type: z.literal("message").optional(),
  role: z.enum(["system", "developer", "user"]),
  content: textOrList(
    z.strictObject({ type: z.literal("input_text"), text: z.string().min(1) })
  ),
});

const stateField =
  /encrypted|sealed|ciphertext|(?:^|[-_])turn[-_]|previous[-_]response|conversation|item[-_]reference|compact|continuation|client[-_]metadata/i;
const schemaType = /^(object|array|string|integer|number|boolean|null)$/;

// Function parameters are client-defined JSON Schema. Keep opaque state and
// remote references out even here, and bound recursion on untrusted input.
const localSchema = (value: unknown, depth = 0): boolean => {
  if (depth > 32) return false;
  if (Array.isArray(value)) {
    return value.every((item) => localSchema(item, depth + 1));
  }
  if (!isObjectRecord(value)) return true;
  for (const [key, child] of Object.entries(value)) {
    if (stateField.test(key) || /^\$.*ref$/i.test(key)) return false;
    if (
      key === "type" &&
      typeof child === "string" &&
      !schemaType.test(child)
    ) {
      return false;
    }
    if (!localSchema(child, depth + 1)) return false;
  }
  return true;
};

const functionDefinition = z.strictObject({
  type: z.literal("function"),
  name: z.string().min(1),
  description: z.string().optional(),
  strict: z.boolean().nullable().optional(),
  parameters: z
    .custom((value) => isObjectRecord(value) && localSchema(value))
    .optional(),
});

const freshBody = z.strictObject({
  model: z.string().min(1),
  input: textOrList(message),
  instructions: z.string().optional(),
  stream: z.boolean().optional(),
  store: z.literal(false).optional(),
  prompt_cache_key: z.string().optional(),
  service_tier: z.string().optional(),
  max_output_tokens: z.number().optional(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  reasoning: z
    .strictObject({
      effort: z.string().optional(),
      summary: z.string().optional(),
    })
    .optional(),
  text: z.strictObject({ verbosity: z.string().optional() }).optional(),
  tools: z
    .custom(
      (value) =>
        Array.isArray(value) &&
        value.every((tool) => functionDefinition.safeParse(tool).success)
    )
    .optional(),
  tool_choice: z.enum(["auto", "required", "none"]).optional(),
  parallel_tool_calls: z.boolean().optional(),
  // Asking for a seal in the response does not send one in the request.
  include: z
    .custom(
      (value) =>
        Array.isArray(value) &&
        value.every((field) => field === "reasoning.encrypted_content")
    )
    .optional(),
});

type CodexRequest = {
  route: {
    provider: string;
    endpoint: ProxyEndpoint;
    operation?: ProxyOperation;
  };
  headers: Headers;
  body: unknown;
};

// Check the original request, before the proxy strips unsupported fields.
export const isSelfContainedCodexRequest = ({
  route,
  headers,
  body,
}: CodexRequest): boolean => {
  if (
    route.provider !== "codex" ||
    route.endpoint !== "responses" ||
    route.operation !== undefined
  ) {
    return false;
  }
  for (const name of headers.keys()) {
    if (stateField.test(name)) return false;
  }
  return freshBody.safeParse(body).success;
};

export const isPortableCodexRequest = (
  input: CodexRequest & { sessionId: string | null }
): boolean => !!input.sessionId?.trim() && isSelfContainedCodexRequest(input);

type Account = Pick<
  ProviderAccountRecord,
  | "id"
  | "provider"
  | "metadata"
  | "accountId"
  | "accountUserId"
  | "createdAt"
  | "updatedAt"
>;
export type CodexModelAccess = "supported" | "denied" | "unknown";
type Evidence = {
  access: Exclude<CodexModelAccess, "unknown">;
  expiresAt: number;
};

const MAX_ENTRIES = 512;
const SUCCESS_TTL_MS = 6 * 60 * 60_000;
const DENIAL_TTL_MS = 20 * 60_000;

const evidenceKey = (account: Account, model: string): string | null => {
  if (
    account.provider !== "codex" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/.test(model)
  ) {
    return null;
  }
  const metadata =
    account.metadata?.provider === "codex" ? account.metadata : null;
  const workspace = metadata?.chatgptAccountId?.trim() || account.accountId;
  // Team members share a workspace. Incomplete identities are only reliable
  // for the lifetime of this version of the account row.
  return JSON.stringify([
    account.id,
    account.createdAt,
    workspace,
    account.accountUserId,
    workspace && account.accountUserId ? null : account.updatedAt,
    model,
  ]);
};

const remember = <T>(entries: Map<string, T>, key: string, value: T) => {
  entries.delete(key);
  if (entries.size >= MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  entries.set(key, value);
};

type FirstTurn = {
  model: string;
  firstItemHash: string;
  rejectedVersion?: number;
};
const createAccessCache = () => {
  const evidence = new Map<string, Evidence>();
  const firstTurns = new Map<string, FirstTurn>();

  return {
    // A rejected portable first request can be retried by the client. Any
    // intervening use, even a simultaneous first turn, voids that claim.
    beginTurn(
      request: ConversationRequest,
      model: string,
      binding: Binding | null,
      portable: boolean
    ) {
      const { id, firstItemHash } = request;
      const previous = firstTurns.get(id);
      firstTurns.delete(id);
      if (!portable || model.length > 200) return null;
      if (
        binding &&
        (binding.version !== previous?.rejectedVersion ||
          binding.lastMainAt !== null ||
          binding.lastSeenAt !== binding.boundAt ||
          previous.model !== model ||
          previous.firstItemHash !== firstItemHash)
      )
        return null;
      const turn: FirstTurn = { model, firstItemHash };
      remember(firstTurns, id, turn);
      return turn;
    },
    get(account: Account, model: string, now = Date.now()): CodexModelAccess {
      const key = evidenceKey(account, model);
      const entry = key ? evidence.get(key) : undefined;
      return entry && entry.expiresAt > now ? entry.access : "unknown";
    },
    recordSuccess(account: Account, model: string, now = Date.now()): void {
      const key = evidenceKey(account, model);
      if (!key) return;
      remember(evidence, key, {
        access: "supported",
        expiresAt: now + SUCCESS_TTL_MS,
      });
    },
    recordDenial(
      account: Account,
      model: string,
      status: number,
      payload: unknown,
      now = Date.now()
    ): boolean {
      const key = evidenceKey(account, model);
      if (
        !key ||
        status !== 400 ||
        !isObjectRecord(payload) ||
        Object.keys(payload).length !== 1 ||
        payload.detail !==
          `The '${model}' model is not supported when using Codex with a ChatGPT account.`
      ) {
        return false;
      }
      remember(evidence, key, {
        access: "denied",
        expiresAt: now + DENIAL_TTL_MS,
      });
      return true;
    },
  };
};

const caches = new WeakMap<object, ReturnType<typeof createAccessCache>>();

export const codexModelAccessFor = (database: object) => {
  let cache = caches.get(database);
  if (!cache) {
    cache = createAccessCache();
    caches.set(database, cache);
  }
  return cache;
};
