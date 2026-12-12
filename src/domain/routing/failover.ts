import type { Database } from "../../db";
import type { ProviderAccountRecord } from "../../db/repositories/provider-accounts";
import type { UsageLimitClassification } from "../../providers/proxies/usage-limit-response";
import { getCachedProviderAccountQuota } from "../providers/provider-account-tracking";
import {
  eligibleAccounts,
  type RoutingPool,
} from "../providers/provider-service";
import {
  placementBurstFor,
  quotaView,
  RECHECK_MS,
  smartOrder,
} from "./placement";

// Named Claude windows already live in the scoped quota cache. Refusals
// without a meter (including exhausted extra credits) cover one model only.
const rests = new Map<string, { at: number; until: number }>();
const restKey = (account: ProviderAccountRecord, model: string) =>
  JSON.stringify([account.id, account.accountId, account.createdAt, model]);

export const observeClaudeQuota = (
  account: ProviderAccountRecord,
  model: string,
  decision: UsageLimitClassification | null,
  startedAt: number,
  now: number
) => {
  if (model.length > 200 || (!decision && !rests.size)) return;
  const key = restKey(account, model);
  const previous = rests.get(key);
  if (!decision && previous && startedAt > previous.at) rests.delete(key);
  if (decision?.kind !== "exhausted") return;
  const exact = decision.blockers.find(({ scope }) => scope.kind === "exact");
  if (!exact) return;
  const until = Math.max(
    previous?.until ?? 0,
    exact.resetsAt ?? now + RECHECK_MS
  );
  rests.delete(key);
  const oldest = rests.keys().next();
  if (rests.size >= 512 && !oldest.done) rests.delete(oldest.value);
  rests.set(key, { at: now, until });
};

export const quotaFor = (
  account: ProviderAccountRecord,
  model: string,
  now: number
) =>
  quotaView(
    getCachedProviderAccountQuota(account),
    model,
    now,
    rests.size && account.provider === "claude" && model.length <= 200
      ? rests.get(restKey(account, model))?.until
      : null
  );

const admissions = new Map<string, number>();

export const admitFailover = (id: string) => {
  admissions.set(id, (admissions.get(id) ?? 0) + 1);
  return () => {
    const count = admissions.get(id) ?? 0;
    if (count > 1) admissions.set(id, count - 1);
    else admissions.delete(id);
  };
};

// The estimate and the proxy both inspect capacity. Only the proxy reserves
// the chosen target, synchronously before yielding to the upstream request.
export const chooseFailover = (
  database: Database,
  route: {
    pool: RoutingPool;
    account: ProviderAccountRecord | null;
    pending: string | null;
    failover: boolean;
  },
  model: string,
  attempted: readonly string[] = [],
  now = Date.now()
) => {
  const { account: source, pool, pending, failover } = route;
  if (!failover || !source || source.provider !== "claude") return null;
  const accounts = eligibleAccounts(pool, now);
  if (
    !attempted.length &&
    (accounts.length < 2 || !quotaFor(source, model, now).exhausted)
  )
    return null;
  const seats = accounts.map((account) => ({
    account,
    id: account.id,
    quota: quotaFor(account, model, now),
  }));
  if (attempted.filter((id) => id !== source.id).length < 2) {
    const available = smartOrder(seats, {
      preferredId: seats[0]?.id ?? null,
      fresh: false,
      burst: placementBurstFor(database).snapshot(now, model),
    }).filter(
      ({ id }) =>
        id !== source.id &&
        !attempted.includes(id) &&
        (admissions.get(id) ?? 0) < 2
    );
    const next = available.find(({ id }) => id === pending) ?? available[0];
    if (next) return { account: next.account, retryAt: null };
  }

  // A busy, untried or reset-less seat warrants a short recheck. Each seat
  // with known blocks needs all its applicable windows to recover.
  const recheck = now + RECHECK_MS;
  let retryAt = Infinity;
  let account = source;
  for (const seat of seats) {
    const at = seat.quota.recoveryAt ?? recheck;
    if (at < retryAt) {
      account = seat.account;
      retryAt = at;
    }
  }
  return { account, retryAt: seats.length ? retryAt : recheck };
};
