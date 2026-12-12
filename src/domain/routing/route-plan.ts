import type { Database } from "../../db";
import type {
  Binding,
  MoveCause,
} from "../../db/repositories/conversation-bindings";
import type { ProviderAccountRecord } from "../../db/repositories/provider-accounts";
import type { Provider } from "../../db/schema";
import { limitAppliesToModel } from "../../providers/account-tracking/limit-scope";
import { describeAccountLimits } from "../providers/account-limits";
import {
  eligibleAccounts,
  selectRoutedAccount,
  type RoutingPool,
} from "../providers/provider-service";
import type { BindingState } from "./binding-store";
import { codexModelAccessFor } from "./codex";

const IDLE_MS = 60 * 60_000;
const DWELL_MS = 10 * 60_000;

const acceptsHandoff = (
  account: ProviderAccountRecord,
  model: string,
  now: number
) => {
  const { windows } = describeAccountLimits(account);
  return windows.every(
    (window) =>
      !limitAppliesToModel(window.scope, model) ||
      (window.resetsAt !== null && window.resetsAt <= now) ||
      window.usedPercent < (window.label === "5h" ? 90 : 98)
  );
};

export type Placement = {
  account: ProviderAccountRecord | null;
  cause?: MoveCause;
  blocked?: "owner" | "model" | "frozen";
};

type PlacementInput = {
  provider: Provider;
  model: string;
  pool: RoutingPool;
  now: number;
  state?: BindingState | null;
  historyOwnerId?: string | null;
  main?: boolean;
  compacted?: boolean;
  forkParent?: Binding | null;
  portable?: boolean;
  rejectedFirstTurn?: boolean;
};

// Without a request body, estimate a new conversation or the next main turn.
// A known Codex conversation needs affirmative proof before it can move.
export const choosePlacement = (
  database: Database,
  input: PlacementInput
): Placement => {
  const { provider, pool, state, model, now } = input;
  const binding = state?.binding;
  const accounts = eligibleAccounts(pool, now);
  const ownerId = binding?.providerAccountId ?? input.historyOwnerId;
  const current = accounts.find((account) => account.id === ownerId);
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
    if (state?.status === "frozen") return { account: null, blocked: "frozen" };
    // An unrecognized history may predate bindings. Only the legacy route
    // can plausibly own its seals; evidence for a different seat is irrelevant.
    const legacy = pool.pinned
      ? selectRoutedAccount(pool.accounts)
      : pool.accounts.find((account) => account.isPrimary);
    const account = accounts.find((candidate) => candidate.id === legacy?.id);
    if (!account) return accounts.length ? ownerBlocked : { account: null };
    return access(account) === "denied" ? modelBlocked : { account };
  }

  const preferred = accounts[0];
  if (!preferred) return { account: null };
  if (current && !codex) {
    if (
      !binding ||
      state?.status !== "settled" ||
      input.main === false ||
      current === preferred ||
      now - binding.boundAt < DWELL_MS
    )
      return { account: current };
    const idle =
      binding.lastMainAt !== null && now - binding.lastMainAt >= IDLE_MS;
    if (!(idle || input.compacted) || !acceptsHandoff(preferred, model, now))
      return { account: current };
    return {
      account: preferred,
      cause: input.compacted ? "compaction" : "idle",
    };
  }

  const parent = input.forkParent;
  if (
    !binding &&
    !codex &&
    parent?.lastMainAt != null &&
    now - parent.lastMainAt < IDLE_MS
  ) {
    const warm = accounts.find(
      (account) => account.id === parent.providerAccountId
    );
    if (warm && acceptsHandoff(warm, model, now)) return { account: warm };
  }
  const available = codex
    ? accounts.filter((account) => access(account) !== "denied")
    : accounts;
  const supported = codex
    ? available.find((account) => access(account) === "supported")
    : null;
  const target =
    available.find((account) => account.id === state?.targetId) ??
    supported ??
    available[0];
  if (!target) return modelBlocked;
  return binding
    ? { account: target, cause: "hard_override" }
    : { account: target };
};
