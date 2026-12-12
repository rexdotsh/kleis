import type { Database } from "../../db";
import type { MoveCause } from "../../db/repositories/conversation-bindings";
import type { ProviderAccountRecord } from "../../db/repositories/provider-accounts";
import type { RoutingSettings } from "../../db/repositories/routing-settings";
import type { Provider } from "../../db/schema";
import { providerAccountSnapshotsRestored } from "../providers/provider-account-tracking";
import {
  automaticAccounts,
  eligibleAccounts,
  selectRoutedAccount,
  type RoutingPool,
} from "../providers/provider-service";
import type { BindingState } from "./binding-store";
import { codexModelAccessFor } from "./codex";
import { quotaFor } from "./failover";
import {
  placementBurstFor,
  type PlacementCandidate,
  smartOrder,
} from "./placement";

const IDLE_MS = 60 * 60_000;
const DWELL_MS = 10 * 60_000;

const acceptsHandoff = ({ quota }: PlacementCandidate) =>
  quota.tier === "a" || quota.tier === "b";

export type Placement = {
  account: ProviderAccountRecord | null;
  cause?: MoveCause;
  blocked?: "owner" | "model" | "frozen" | "pool";
  fresh?: PlacementCandidate;
  forcedPrimary?: boolean;
};

type PlacementInput = {
  provider: Provider;
  model: string;
  pool: RoutingPool;
  settings: RoutingSettings;
  now: number;
  state?: BindingState | null;
  historyOwnerId?: string | null;
  main?: boolean;
  compacted?: boolean;
  forkParent?: BindingState | null;
  portable?: boolean;
  rejectedFirstTurn?: boolean;
};

// Without a request body, estimate a new conversation or the next main turn.
// A known Codex conversation needs affirmative proof before it can move.
export const choosePlacement = (
  database: Database,
  input: PlacementInput
): Placement => {
  const plan = pickAccount(database, input);
  if (input.settings.forcePrimary && plan.account?.isPrimary)
    plan.forcedPrimary = true;
  return plan;
};

const pickAccount = (database: Database, input: PlacementInput): Placement => {
  const { provider, pool, state, model, now, settings, forkParent } = input;
  const binding = state?.binding;
  const eligible = eligibleAccounts(pool, now);
  const ownerId = binding?.providerAccountId ?? input.historyOwnerId;
  const current = eligible.find((account) => account.id === ownerId);
  const codex = provider === "codex";
  const portable = input.portable ?? !ownerId;
  const access = (account: ProviderAccountRecord) =>
    codexModelAccessFor(database).get(account, model, now);
  const modelBlocked = { account: null, blocked: "model" } as const;
  const ownerBlocked = { account: null, blocked: "owner" } as const;

  if (codex && ownerId) {
    // A plaintext title can share a session with sealed history. Only an
    // exclusive first-turn rejection proves the old owner wrote nothing.
    if (state?.status === "pending" || state?.status === "unsettled")
      return ownerBlocked;
    if (current && access(current) !== "denied") return { account: current };
    if (!portable || !input.rejectedFirstTurn || state?.status !== "settled")
      return current ? modelBlocked : ownerBlocked;
  }
  if (codex && !portable) {
    if (state?.status === "frozen" || forkParent?.status === "frozen")
      return { account: null, blocked: "frozen" };
    if (forkParent && forkParent.status !== "settled") return ownerBlocked;
    // A copied history can carry its parent's seals. Without a known parent,
    // only the legacy route can plausibly own an unrecognized history.
    const legacy = pool.pinned
      ? selectRoutedAccount(pool.accounts)
      : pool.accounts.find((account) => account.isPrimary);
    const inheritedId = forkParent?.binding?.providerAccountId ?? legacy?.id;
    const account = eligible.find((candidate) => candidate.id === inheritedId);
    if (!account) return eligible.length ? ownerBlocked : { account: null };
    return access(account) === "denied" ? modelBlocked : { account };
  }

  const boundClaude = codex ? undefined : current;
  if (boundClaude) {
    if (!binding) return { account: boundClaude };
    const idle =
      binding.lastMainAt !== null && now - binding.lastMainAt >= IDLE_MS;
    if (
      state?.status !== "settled" ||
      input.main === false ||
      (!idle && !input.compacted) ||
      now - binding.boundAt < DWELL_MS
    )
      return { account: boundClaude };
  }

  const requirePrimary = !settings.pooling && !pool.pinned;
  const accounts = automaticAccounts(
    pool,
    eligible,
    boundClaude?.id,
    settings.forcePrimary || requirePrimary
  );
  const primary = accounts.find((account) => account.isPrimary);
  if (requirePrimary && !primary) return { account: boundClaude ?? null };
  const preferred = primary ?? accounts[0];
  if (!preferred) {
    if (
      !pool.pinned &&
      settings.pooling &&
      pool.accounts.some((seat) => seat.enabled && !seat.pooled)
    )
      return { account: null, blocked: "pool" };
    return { account: null };
  }
  const seats = accounts
    .map((account) => ({
      account,
      id: account.id,
      quota: quotaFor(account, model, now),
      ...(codex && { access: access(account) }),
    }))
    .filter((seat) => seat.access !== "denied");
  const first = seats[0];
  if (!first) return modelBlocked;
  const forced =
    settings.forcePrimary && seats.find(({ account }) => account.isPrimary);
  if (!binding && forced) return { account: forced.account };
  const parent = forkParent?.status === "settled" ? forkParent.binding : null;
  if (
    !binding &&
    !codex &&
    parent?.lastMainAt != null &&
    now - parent.lastMainAt < IDLE_MS
  ) {
    const warm = seats.find((seat) => seat.id === parent.providerAccountId);
    if (warm && acceptsHandoff(warm)) return { account: warm.account };
  }
  if (!binding && !portable) return { account: preferred };

  const pending = seats.find(({ id }) => id === state?.targetId);
  if (pending) return { account: pending.account };

  // Missing snapshots aren't evidence of an unexplored seat during startup.
  const burst =
    settings.pooling &&
    (state === null || state?.status === "settled") &&
    Bun.peek.status(providerAccountSnapshotsRestored()) === "fulfilled"
      ? placementBurstFor(database).snapshot(now, model)
      : null;
  const smart = settings.pooling && !forced;
  let target = forced || first;
  if (smart) {
    target =
      smartOrder(seats, {
        preferredId: preferred.id,
        fresh: !binding || !!input.rejectedFirstTurn,
        burst,
      })[0] ?? first;
  } else if (codex && !forced) {
    target = seats.find(({ access }) => access === "supported") ?? first;
  }
  if (boundClaude) {
    const source = seats.find((seat) => seat.account === boundClaude);
    if (
      target.account === boundClaude ||
      (settings.failover && source?.quota.exhausted) ||
      !acceptsHandoff(target) ||
      (smart && source?.quota.tier === target.quota.tier)
    )
      return { account: boundClaude };
    return {
      account: target.account,
      cause: input.compacted ? "compaction" : "idle",
    };
  }

  if (binding) return { account: target.account, cause: "hard_override" };
  return {
    account: target.account,
    ...(burst && { fresh: target }),
  };
};
