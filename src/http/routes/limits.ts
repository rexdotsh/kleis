import { zValidator } from "@hono/zod-validator";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";

import type { Database } from "../../db";
import {
  bindingQuery,
  boundCountsQuery,
} from "../../db/repositories/conversation-bindings";
import {
  type ProviderAccountRecord,
  selectProviderAccounts,
  toProviderAccountRecord,
} from "../../db/repositories/provider-accounts";
import {
  resolveRoutingSettings,
  routingSettingsQuery,
} from "../../db/repositories/routing-settings";
import { apiKeys, type Provider } from "../../db/schema";
import { describeAccountLimits } from "../../domain/providers/account-limits";
import { bindingIdForSession } from "../../domain/providers/conversation-request";
import type { RoutingPool } from "../../domain/providers/provider-service";
import { bindingStoreFor } from "../../domain/routing/binding-store";
import { chooseFailover } from "../../domain/routing/failover";
import { choosePlacement } from "../../domain/routing/route-plan";
import {
  isModelInScope,
  parseModelForProxyRoute,
  proxyRouteTable,
} from "../proxy-routing";

const querySchema = z.object({
  session: z.string().trim().min(1).max(512).optional(),
  model: z.string().trim().min(1).max(200).optional(),
});

const routes = proxyRouteTable.filter((route) => !route.operation);

const providerForModel = (model: string): Provider | undefined => {
  const [prefix] = model.split("/");
  if (prefix === model) return model.startsWith("claude-") ? "claude" : "codex";
  return routes.find(
    ({ provider, publicProvider }) =>
      prefix === provider || prefix === publicProvider
  )?.provider;
};

export const routingScopes = {
  revokedAt: apiKeys.revokedAt,
  expiresAt: apiKeys.expiresAt,
  providerScopeJson: apiKeys.providerScopeJson,
  modelScopeJson: apiKeys.modelScopeJson,
  accountScopeJson: apiKeys.accountScopeJson,
};

const scopeList = z.array(z.string());
const scopes = (value: string | null) =>
  value === null ? null : scopeList.parse(JSON.parse(value));

const allowsProvider = (value: string | null, provider: Provider) => {
  if (value === null) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return value === provider;
  }
  if (typeof parsed === "string") return parsed === provider;
  return scopeList.safeParse(parsed).data?.includes(provider) ?? false;
};

// The admin list and limits read a single snapshot. Calling findRoutingPool
// per binding would mix cached pins with newer permissions and add N+1 reads.
export const scopedPool = (
  key: Pick<typeof apiKeys.$inferSelect, keyof typeof routingScopes>,
  all: readonly ProviderAccountRecord[],
  provider: Provider,
  now: number
): RoutingPool | null => {
  const models = scopes(key.modelScopeJson);
  if (
    key.revokedAt !== null ||
    (key.expiresAt !== null && key.expiresAt <= now) ||
    !allowsProvider(key.providerScopeJson, provider) ||
    (models && !models.some((model) => providerForModel(model) === provider))
  )
    return null;
  const pins = scopes(key.accountScopeJson);
  if (pins?.some((id) => !all.some((account) => account.id === id)))
    return null;
  const seats = all.filter((account) => account.provider === provider);
  const pinned = seats.filter((account) => pins?.includes(account.id));
  return {
    accounts: pinned.length ? pinned : seats,
    pinned: pinned.length > 0,
  };
};

// An observation of this process, without the next turn's body or proof of
// compaction. Even an idle handoff is only an estimate here.
export const createLimitsRoutes = (database: Database) =>
  new Hono().get("/", zValidator("query", querySchema), async (context) => {
    context.header("Cache-Control", "no-store");
    const apiKey = context.get("apiKey");
    const { session, model } = context.req.valid("query");
    const requested = model
      ? routes.filter(({ provider }) => providerForModel(model) === provider)
      : routes;
    if (!requested.length)
      return context.json(
        { error: "bad_request", message: "Unknown model prefix" },
        400
      );
    const ids = session
      ? requested.map(({ provider }) =>
          bindingIdForSession(apiKey.id, provider, session)
        )
      : [];
    const [[key], seats, counts, rows, ...bindings] = await database.batch([
      database
        .select({ ...routingScopes, key: apiKeys.key })
        .from(apiKeys)
        .where(eq(apiKeys.id, apiKey.id)),
      selectProviderAccounts(database),
      boundCountsQuery(database, apiKey.id),
      routingSettingsQuery(database),
      ...ids.map((id) => bindingQuery(database, id)),
    ]);
    const now = Date.now();
    if (!key || key.key !== apiKey.key)
      return context.json({ error: "unauthorized" }, 401);
    const records = seats.map(toProviderAccountRecord);
    const settings = resolveRoutingSettings(rows);
    const accounts = [];
    for (const [index, route] of requested.entries()) {
      const { provider } = route;
      const id = ids[index];
      const pool = scopedPool(key, records, provider, now);
      if (
        !pool ||
        (model &&
          !isModelInScope({
            model,
            route,
            modelScopes: scopes(key.modelScopeJson),
          }))
      ) {
        if (!model) continue;
        return context.json(
          { error: "forbidden", message: "Model outside key scope" },
          403
        );
      }
      const state = id
        ? bindingStoreFor(database).estimate(id, bindings[index]?.[0] ?? null)
        : null;
      const upstream =
        parseModelForProxyRoute(model, route).upstreamModel ?? "";
      const { account } = choosePlacement(database, {
        provider,
        settings: settings[provider],
        pool,
        state,
        now,
        model: upstream,
      });
      const routePlan = {
        account,
        pool,
        failover: settings[provider].failover,
        pending: state?.targetId ?? null,
      };
      const routed =
        chooseFailover(database, routePlan, upstream, [], now)?.account ??
        account;
      for (const account of pool.accounts) {
        const bound =
          counts.find(
            (row) =>
              row.provider === provider && row.providerAccountId === account.id
          )?.bound ?? 0;
        const selected = account.id === routed?.id;
        if (
          pool.pinned ||
          bound ||
          selected ||
          (account.enabled && account.isPrimary)
        ) {
          accounts.push({
            ...describeAccountLimits(account),
            bound,
            routed: selected,
          });
        }
      }
    }
    return context.json({ accounts });
  });
