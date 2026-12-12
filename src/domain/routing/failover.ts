import type { Database } from "../../db";
import type { ProviderAccountRecord } from "../../db/repositories/provider-accounts";
import type { RoutingSettings } from "../../db/repositories/routing-settings";
import { limitAppliesToModel } from "../../providers/account-tracking/limit-scope";
import type {
  UsageLimitBlocker,
  UsageLimitClassification,
} from "../../providers/proxies/usage-limit-response";
import { getCachedProviderAccountQuota } from "../providers/provider-account-tracking";
import {
  eligibleAccounts,
  type RoutingPool,
} from "../providers/provider-service";
import { placementBurstFor, quotaView, smartOrder } from "./placement";

const RECHECK_MS = 10_000;
type Rest = UsageLimitBlocker & { until: number };

// A full subscription meter may still allow paid usage. Only a refused
// request establishes a rest, independent of later polls and live readings.
const rests = new Map<string, Map<string, Rest>>();
const restKey = (account: ProviderAccountRecord) =>
  JSON.stringify([account.id, account.accountId, account.createdAt]);

const remember = <T>(
  cache: Map<string, T>,
  key: string,
  value: T,
  limit: number
) => {
  cache.delete(key);
  const oldest = cache.keys().next();
  if (cache.size >= limit && !oldest.done) cache.delete(oldest.value);
  cache.set(key, value);
};

export const restClaudeAccount = (
  account: ProviderAccountRecord,
  model: string,
  decision: Extract<UsageLimitClassification, { kind: "exhausted" }>,
  now: number
) => {
  const key = restKey(account);
  const scopes = rests.get(key) ?? new Map<string, Rest>();
  for (const [id, rest] of scopes) if (rest.until <= now) scopes.delete(id);
  // A unified reset without a named window cannot block other models.
  const blockers = [...decision.blockers];
  if (decision.resetsAt && !blockers.some((block) => block.resetsAt !== null)) {
    blockers.push({
      scope: { kind: "exact", model },
      resetsAt: decision.resetsAt,
    });
  }
  for (const { scope, resetsAt } of blockers) {
    if (scope.kind === "exact" && scope.model.length > 200) continue;
    const id = JSON.stringify(scope);
    const previous = scopes.get(id);
    if (previous?.resetsAt && previous.resetsAt >= (resetsAt ?? 0)) continue;
    remember(
      scopes,
      id,
      { scope, resetsAt, until: resetsAt ?? now + RECHECK_MS },
      32
    );
  }
  remember(rests, key, scopes, 512);
};

export const claudeRest = (
  account: ProviderAccountRecord,
  model: string,
  now: number
) => {
  if (!rests.size || account.provider !== "claude") return null;
  const scopes = rests.get(restKey(account));
  if (!scopes) return null;
  let latest: Rest | null = null;
  for (const rest of scopes.values()) {
    const { scope, until } = rest;
    if (until <= now) continue;
    const applies =
      scope.kind === "exact"
        ? scope.model === model
        : limitAppliesToModel(scope, model);
    if (applies && (!latest || (rest.resetsAt ?? 0) > (latest.resetsAt ?? 0)))
      latest = rest;
  }
  return latest;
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
    claudeRest(account, model, now)?.until
  );

export const canFailover = (
  settings: RoutingSettings,
  source: ProviderAccountRecord
) => settings.failover && !(settings.forcePrimary && source.isPrimary);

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
    settings: RoutingSettings;
  },
  model: string,
  attempted: readonly string[] = [],
  now = Date.now()
) => {
  const { account: source, pool, pending, settings } = route;
  if (!source || source.provider !== "claude" || !settings.failover)
    return null;
  const rest = claudeRest(source, model, now);
  if (!attempted.length && !rest) return null;
  if (!canFailover(settings, source))
    return rest && { account: source, retryAt: rest.until };
  const accounts = eligibleAccounts(pool, now);
  if (!attempted.length && accounts.length < 2) return null;
  const available = [];
  let retryAt = Infinity;
  let account = source;
  for (const seat of accounts) {
    const block = seat === source ? rest : claudeRest(seat, model, now);
    if (block) {
      if (block.resetsAt !== null && block.resetsAt < retryAt) {
        account = seat;
        retryAt = block.resetsAt;
      }
      continue;
    }
    const { id } = seat;
    if (
      id === source.id ||
      attempted.includes(id) ||
      (admissions.get(id) ?? 0) >= 2
    )
      continue;
    available.push({
      account: seat,
      id,
      quota: quotaView(getCachedProviderAccountQuota(seat), model, now),
    });
  }
  if (
    available.length &&
    attempted.filter((id) => id !== source.id).length < 2
  ) {
    const next =
      available.find(({ id }) => id === pending) ??
      smartOrder(available, {
        preferredId: accounts[0]?.id ?? null,
        fresh: false,
        burst: placementBurstFor(database).snapshot(now, model),
      })[0] ??
      available[0];
    if (next) return { account: next.account, retryAt: null };
  }
  return {
    account,
    retryAt: Number.isFinite(retryAt) ? retryAt : now + RECHECK_MS,
  };
};
