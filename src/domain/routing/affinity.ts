import type { Database } from "../../db";
import type { Binding } from "../../db/repositories/conversation-bindings";
import { getRoutingSettings } from "../../db/repositories/routing-settings";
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
  automaticAccounts,
  eligibleAccounts,
  type RoutingPool,
} from "../providers/provider-service";
import { bindingStoreFor } from "./binding-store";
import { codexModelAccessFor } from "./codex";
import { claudeRest } from "./failover";
import { placementBurstFor } from "./placement";
import { choosePlacement, type Placement } from "./route-plan";

export class RoutingChangedError extends Error {}

type RouteInput = {
  apiKeyId: string;
  provider: Provider;
  model: string;
  request: ConversationRequest | null;
  allowAmbiguous: boolean;
  signal: AbortSignal;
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
  pending: string | null;
  failover: boolean;
  resolve(id: string, served?: string): Promise<string | null>;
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
  const parentId =
    provider === "codex" && !portable
      ? request?.parentId
      : request?.forkParentId;
  const parent = parentId && !state?.binding ? await store.get(parentId) : null;
  const settings = (await getRoutingSettings(database))[provider];
  const policy = { provider, model, settings };
  let pool = await readPool();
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
  const now = Date.now();
  const plan: Placement =
    provider === "codex" && request?.history?.ambiguous && !input.allowAmbiguous
      ? { account: null, blocked: "owner" }
      : choosePlacement(database, {
          ...policy,
          pool,
          state,
          historyOwnerId,
          main,
          compacted,
          portable,
          rejectedFirstTurn: !!initial && !!claim,
          forkParent: parent,
          now,
        });
  const { account, cause } = plan;
  const resolve = async (id: string, served?: string) => {
    const current = await readPool();
    const at = Date.now();
    const allowed = eligibleAccounts(current, at);
    if (
      served &&
      !automaticAccounts(current, allowed).some((seat) => seat.id === served)
    )
      return null;
    const winner = allowed.find((candidate) => candidate.id === id);
    if (winner && (!served || id === served || !claudeRest(winner, model, at)))
      return id;
    if (provider === "codex") return null;
    // A failover CAS can lose to a writer that still sees the rested seat.
    if (served) return served;
    return (
      choosePlacement(database, { ...policy, pool: current, now: at }).account
        ?.id ?? null
    );
  };
  const routing = { resolve, failover: settings.failover };
  if (
    !request ||
    (request.history && !previous) ||
    !account ||
    (initial && (state?.status !== "settled" || !cause))
  ) {
    return {
      ...plan,
      ...routing,
      pool,
      binding: initial,
      pending: state?.targetId ?? null,
    };
  }

  const slot =
    plan.fresh &&
    placementBurstFor(database).reserve(request.id, plan.fresh, now, model);
  const explicit =
    (provider === "codex" && !portable) ||
    plan.forcedPrimary ||
    (!settings.pooling && !pool.pinned && account.isPrimary);
  const openingOwner = !previous?.bound && account.id === historyOwnerId;
  try {
    const result =
      initial && cause
        ? await store.move(initial, account.id, cause, resolve, explicit)
        : await store.create(
            {
              id: request.id,
              provider,
              apiKeyId,
              providerAccountId: account.id,
              parentId: request.parentId,
              client: request.client,
            },
            resolve,
            explicit || (openingOwner && "insert-only")
          );
    // A CAS loser follows the winner. Pending moves serve the source while
    // permitted; neither an old source nor a stale target grants permission.
    pool = await readPool();
    const actual = choosePlacement(database, {
      ...policy,
      pool,
      state: result,
      historyOwnerId,
      portable,
      forkParent: parent,
      main: false,
      now: Date.now(),
    });
    const binding = result.binding;
    // If an opt-out vetoes the insert, Codex needs a durable owner for
    // the next turn's sealed history.
    if (provider === "codex" && !binding && !explicit && actual.account)
      throw new RoutingChangedError();
    const won =
      result.applied &&
      binding &&
      actual.account?.id === binding.providerAccountId;
    if (
      won &&
      !input.signal.aborted &&
      binding.providerAccountId === account.id
    )
      slot?.commit();
    return {
      ...actual,
      ...routing,
      pool,
      binding,
      pending: result.targetId,
      rejectFirstTurn: () => {
        if (claim && won) claim.rejectedVersion = binding.version;
      },
    };
  } finally {
    slot?.release();
  }
};

export const observeTurn = async (
  database: Database,
  input: {
    binding: Binding | null;
    request: ConversationRequest | null;
    providerAccountId: string;
    startedAt: number;
    status: number;
    usage: TokenUsage | null;
    failover: ConversationRoute["resolve"] | null;
  }
) => {
  const { binding, request, providerAccountId, startedAt, usage, status } =
    input;
  if (!request) return;
  const success = status >= 200 && status < 300;
  if (!binding) {
    if (success) rememberHistory(request, providerAccountId, false);
    return;
  }
  const store = bindingStoreFor(database);
  const observation = { providerAccountId, startedAt };
  if (!success) return store.touch(binding, observation);
  const turn = classifyTurn(request, binding);
  const { cachedTokens, contextTokens } = usage ? promptTokens(usage) : binding;
  const fingerprint = usage && mainFingerprint(request, contextTokens);
  const main = turn === "main" || (turn === "seed" && !!fingerprint);
  let served = binding;
  const { failover } = input;
  if (binding.providerAccountId !== providerAccountId) {
    // A complete sessionless history can identify a conversation without
    // tools or a main fingerprint. An explicit title must never move it.
    const historyTurn = request.history && request.turnHint !== "side";
    const mainTurn = main && (turn === "main" || binding.lastMainAt === null);
    if (!failover || (!historyTurn && !mainTurn)) return;
    const resolve = (id: string) => failover(id, providerAccountId);
    if ((await resolve(providerAccountId)) !== providerAccountId) return;
    const result = await store.move(
      binding,
      providerAccountId,
      "failover",
      resolve
    );
    if (
      !result.applied ||
      result.binding?.providerAccountId !== providerAccountId
    )
      return;
    served = result.binding;
  }
  rememberHistory(request, providerAccountId, true);
  if (!main) return store.touch(served, observation);
  store.touch(served, {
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
