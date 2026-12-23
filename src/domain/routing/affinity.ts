import type { Database } from "../../db";
import type { Binding } from "../../db/repositories/conversation-bindings";
import type { Provider } from "../../db/schema";
import type { TokenUsage } from "../../usage/token-usage";
import { promptTokens } from "../../usage/prompt-cache";
import {
  classifyTurn,
  mainFingerprint,
  rememberHistory,
  type ConversationRequest,
} from "../providers/conversation-request";
import {
  eligibleAccounts,
  type RoutingPool,
} from "../providers/provider-service";
import { bindingStoreFor } from "./binding-store";
import { codexModelAccessFor } from "./codex";
import { choosePlacement, type Placement } from "./route-plan";

type RouteInput = {
  apiKeyId: string;
  provider: Provider;
  model: string;
  request: ConversationRequest | null;
  allowAmbiguous: boolean;
  portable: boolean;
  readPool(): Promise<RoutingPool>;
};

const matchesMarker = (request: ConversationRequest, row: Binding) =>
  row.compactionPending === row.version &&
  row.compactionHash !== null &&
  request.compactionDigests.includes(row.compactionHash);

export type ConversationRoute = Placement & {
  pool: RoutingPool;
  binding: Binding | null;
  rejectFirstTurn?: () => void;
};

export const routeConversation = async (
  database: Database,
  input: RouteInput
): Promise<ConversationRoute> => {
  const { apiKeyId, provider, model, request, portable, readPool } = input;
  const store = bindingStoreFor(database);
  const previous = request?.history?.previous;
  const historyOwnerId = previous?.accountId ?? null;
  const state =
    request && (!request.history || previous?.bound)
      ? await store.get(request.id)
      : null;
  const parent =
    request?.forkParentId && !state?.binding
      ? await store.get(request.forkParentId)
      : null;
  let pool = await readPool();
  if (
    provider === "codex" &&
    request?.history?.ambiguous &&
    !input.allowAmbiguous
  )
    return { account: null, blocked: "owner", binding: null, pool };
  const initial = state?.binding ?? null;
  const main = request !== null && classifyTurn(request, initial) === "main";
  const compacted = main && initial !== null && matchesMarker(request, initial);
  const claim =
    request && !request.history && provider === "codex"
      ? codexModelAccessFor(database).beginTurn(
          request,
          model,
          initial,
          portable
        )
      : null;
  const plan = choosePlacement(database, {
    provider,
    pool,
    model,
    state,
    historyOwnerId,
    main,
    compacted,
    portable,
    rejectedFirstTurn: !!initial && !!claim,
    forkParent: parent?.status === "settled" ? parent.binding : null,
    now: Date.now(),
  });
  const { account, cause } = plan;
  if (
    !request ||
    (request.history && !previous) ||
    !account ||
    (initial && (state?.status !== "settled" || !cause))
  ) {
    return { ...plan, pool, binding: initial };
  }

  const resolve = async (id: string) => {
    const current = await readPool();
    const allowed = eligibleAccounts(current, Date.now());
    if (allowed.some((candidate) => candidate.id === id)) return id;
    if (provider === "codex") return null;
    return (
      choosePlacement(database, {
        provider,
        pool: current,
        model,
        now: Date.now(),
      }).account?.id ?? null
    );
  };

  const result =
    initial && cause
      ? await store.move(initial, account.id, cause, resolve)
      : await store.create(
          {
            id: request.id,
            provider,
            apiKeyId,
            providerAccountId: account.id,
            parentId: request.parentId,
            client: request.client,
          },
          resolve
        );
  // A CAS loser follows the winner. Pending moves serve the source while
  // permitted; neither an old source nor a stale target grants permission.
  pool = await readPool();
  const actual = choosePlacement(database, {
    provider,
    model,
    pool,
    state: result,
    historyOwnerId,
    portable,
    main: false,
    now: Date.now(),
  });
  const binding = result.binding;
  return {
    ...actual,
    pool,
    binding,
    rejectFirstTurn: () => {
      if (
        claim &&
        result.applied &&
        binding &&
        actual.account?.id === binding.providerAccountId
      )
        claim.rejectedVersion = binding.version;
    },
  };
};

export const observeTurn = (
  database: Database,
  input: {
    binding: Binding | null;
    request: ConversationRequest | null;
    providerAccountId: string;
    startedAt: number;
    status: number;
    usage: TokenUsage | null;
  }
) => {
  const { binding, request, providerAccountId, startedAt, usage, status } =
    input;
  if (!request) return;
  const success = status >= 200 && status < 300;
  if (success && (!binding || binding.providerAccountId === providerAccountId))
    rememberHistory(request, providerAccountId, !!binding);
  if (!binding) return;
  const store = bindingStoreFor(database);
  const observation = { providerAccountId, startedAt };
  const turn = classifyTurn(request, binding);
  const { cachedTokens, contextTokens } = usage ? promptTokens(usage) : binding;
  const fingerprint = usage && mainFingerprint(request, contextTokens);
  if (!success || turn === "side" || (turn === "seed" && !fingerprint))
    return store.touch(binding, observation);
  store.touch(binding, {
    ...observation,
    main: {
      contextTokens,
      cachedTokens,
      fingerprint,
      firstItemHash: request.firstItemHash,
      compactionDigest:
        turn === "main"
          ? (usage?.compactionDigest ??
            (matchesMarker(request, binding) ? null : undefined))
          : undefined,
    },
  });
};
