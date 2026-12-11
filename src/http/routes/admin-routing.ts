import { zValidator } from "@hono/zod-validator";
import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";

import type { Database } from "../../db";
import {
  bindingMovesQuery,
  type Binding,
} from "../../db/repositories/conversation-bindings";
import {
  type ProviderAccountRecord,
  selectProviderAccounts,
  toProviderAccountRecord,
} from "../../db/repositories/provider-accounts";
import { apiKeys, conversationBindings as bindings } from "../../db/schema";
import { eligibleAccounts } from "../../domain/providers/provider-service";
import { bindingStoreFor } from "../../domain/routing/binding-store";
import { createRoutingSettingsRoutes } from "./admin-routing-settings";
import { routingScopes, scopedPool } from "./limits";

const moveSchema = z.strictObject({
  to: z.string().min(1).max(200),
  expectedVersion: z.int().positive(),
});

const withKeyScopes = (db: Database, id?: string) =>
  db
    .select({ binding: bindings, ...routingScopes })
    .from(bindings)
    .innerJoin(apiKeys, eq(bindings.apiKeyId, apiKeys.id))
    .where(id ? eq(bindings.id, id) : undefined)
    .orderBy(desc(bindings.lastSeenAt))
    .limit(100);

const allowedAccounts = (
  row: Awaited<ReturnType<typeof withKeyScopes>>[number],
  accounts: ProviderAccountRecord[]
) => {
  const { provider } = row.binding;
  if (provider === "codex") return [];
  const now = Date.now();
  const pool = scopedPool(row, accounts, provider, now);
  return pool ? eligibleAccounts(pool, now).map((account) => account.id) : [];
};

const view = (binding: Binding, allowed: string[]) => ({
  id: binding.id,
  apiKeyId: binding.apiKeyId,
  provider: binding.provider,
  providerAccountId: binding.providerAccountId,
  parentId: binding.parentId,
  client: binding.client,
  version: binding.version,
  contextTokens: binding.contextTokens,
  cachedTokens: binding.cachedTokens,
  createdAt: binding.createdAt,
  boundAt: binding.boundAt,
  lastSeenAt: binding.lastSeenAt,
  lastMainAt: binding.lastMainAt,
  targetAccountIds: allowed.filter((id) => id !== binding.providerAccountId),
});

const readBinding = async (db: Database, id: string) => {
  const [[row], accounts] = await db.batch([
    withKeyScopes(db, id),
    selectProviderAccounts(db),
  ]);
  return (
    row && {
      binding: row.binding,
      allowed: allowedAccounts(row, accounts.map(toProviderAccountRecord)),
    }
  );
};

const conflict = {
  error: "conflict",
  message: "Binding changed. Reload before moving it again.",
};

export const createAdminRoutingRoutes = (db: Database) =>
  new Hono()
    .route("/settings", createRoutingSettingsRoutes(db))
    .get("/", async (context) => {
      const [rows, moves, seats] = await db.batch([
        withKeyScopes(db),
        bindingMovesQuery(db),
        selectProviderAccounts(db),
      ]);
      const accounts = seats.map(toProviderAccountRecord);
      return context.json({
        bindings: rows.map((row) =>
          view(row.binding, allowedAccounts(row, accounts))
        ),
        moves,
      });
    })
    .post(
      "/bindings/:id/move",
      zValidator("json", moveSchema),
      async (context) => {
        const id = context.req.param("id");
        const { to, expectedVersion } = context.req.valid("json");
        let current = await readBinding(db, id);
        if (!current)
          return context.json(
            { error: "not_found", message: "Binding not found" },
            404
          );
        const { binding, allowed } = current;
        if (binding.version !== expectedVersion)
          return context.json(conflict, 409);
        if (binding.provider === "codex") {
          return context.json(
            {
              error: "codex_history_not_portable",
              message:
                "Codex history may be tied to this account. Start a fresh session to change accounts.",
            },
            400
          );
        }
        if (binding.providerAccountId === to || !allowed.includes(to)) {
          return context.json(
            {
              error: "bad_request",
              message: "Target account is not eligible for this binding",
            },
            400
          );
        }
        const result = await bindingStoreFor(db).move(
          binding,
          to,
          "manual",
          async (accountId) => {
            current = await readBinding(db, id);
            if (!current) return null;
            return current.allowed.includes(accountId)
              ? accountId
              : (current.allowed[0] ?? null);
          }
        );
        if (result.status === "unsettled" || result.status === "frozen") {
          return context.json(
            {
              error: "unavailable",
              message: "Move not confirmed. Reload to check the binding.",
            },
            503
          );
        }
        if (
          !result.applied ||
          !result.binding ||
          current?.binding.version !== result.binding.version ||
          !current.allowed.includes(to)
        )
          return context.json(conflict, 409);
        return context.json({ binding: view(result.binding, current.allowed) });
      }
    );
