import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";

import { db } from "../../db";
import { withLimitScopes } from "../../domain/providers/account-limits";
import { needsReauthorization } from "../../domain/providers/provider-account-health";
import {
  completeProviderOAuth,
  importProviderAccount,
  ProviderReauthorizationTargetError,
  refreshProviderAccount,
  startProviderOAuth,
} from "../../domain/providers/provider-service";
import {
  expireProviderAccountTracking,
  listProviderAccountQuotas,
  peekProviderAccountProfiles,
  peekProviderAccountQuotas,
  providerAccountSnapshotsRestored,
  queryCodexThreadUsage,
} from "../../domain/providers/provider-account-tracking";
import {
  describeClaudeResets,
  describeCodexResets,
  ResetSpendConflict,
  ResetSpendError,
  spendSavedReset,
} from "../../domain/providers/reset-spends";
import {
  reauthLinkUnsupportedReason,
  shareConnectLink,
  shareReauthLink,
} from "../../domain/providers/account-links";
import {
  listProviderAccountsWithLinks,
  revokeConnectLink,
  revokeReauthLink,
} from "../../db/repositories/account-links";
import { summarizeProviderAccountUsage } from "../../db/repositories/account-usage";
import {
  deleteProviderAccount,
  findProviderAccountById,
  listProviderAccounts,
  listProviderStatuses,
  summarizeProviderStatuses,
  setProviderAccountsEnabled,
  setPrimaryProviderAccount,
  type ProviderAccountRecord,
  updateProviderAccountProfile,
  ProviderAccountReauthorizationConflict,
} from "../../db/repositories/provider-accounts";
import { providers } from "../../db/schema";
import {
  parseImportedProviderAccountMetadata,
  providerAccountMetadataSchema,
  resolveImportedProviderAccountId,
  type ProviderAccountMetadata,
} from "../../providers/metadata";
import { readCodexAccessTokenUserId } from "../../providers/codex";
import {
  readDailyAccountUsage,
  readProviderAccountUsageDetail,
  readUsageGroups,
} from "../../usage/usage-cache";
import { normalizeEditableText, resolvePatchedValue } from "../../utils/patch";
import {
  idListSchema,
  resolveUsageWindow,
  usageDaysSchema,
  usageWindowQuerySchema,
} from "./usage-window";
import { toMillisecondsTimestamp } from "../../utils/timestamp";
import { resolveExternalRequestUrl } from "../utils/request-origin";

const accountIdParamsSchema = z.strictObject({
  id: z.string().trim().min(1).max(120),
});

const oauthProviderParamsSchema = z.strictObject({
  provider: z.enum(providers),
});

const updateProviderStatusBodySchema = z.strictObject({
  enabled: z.boolean(),
});

const connectLinkBodySchema = oauthProviderParamsSchema.extend({
  label: z.string().trim().min(1).max(160),
});

const oauthStartBodySchema = z.strictObject({
  options: z.record(z.string(), z.unknown()).optional(),
});

const oauthCompleteBodySchema = z.strictObject({
  state: z.string().trim().min(1),
  code: z.string().trim().min(1).optional(),
});

const importAccountBodySchema = z.strictObject({
  accessToken: z.string().trim().min(1),
  refreshToken: z.string().trim().min(1).nullable().optional(),
  expiresAt: z.int().positive(),
  accountId: z.string().trim().min(1).max(200).nullable().optional(),
  label: z.string().trim().min(1).max(160).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
});

const updateAccountBodySchema = z.strictObject({
  accountId: z.string().trim().max(200).nullable().optional(),
  label: z.string().trim().max(160).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
});

const codexThreadUsageBodySchema = z.strictObject({
  threadIds: z.array(z.string().trim().min(1).max(200)).min(1).max(100),
});

const resetSpendParamsSchema = accountIdParamsSchema.extend({
  provider: z.enum(["codex", "claude"]),
});

const resetSpendBodySchema = z.strictObject({
  resetId: z.string().trim().min(1).max(300),
});

const dailyTokensQuerySchema = z.strictObject({
  days: usageDaysSchema,
});

const dailyTokensBatchQuerySchema = z.strictObject({
  days: usageDaysSchema,
  ids: idListSchema.optional(),
  provider: z.enum(providers).optional(),
});

const accountNotFoundBody = {
  error: "not_found",
  message: "Account not found",
} as const;

const invalidMetadataBody = {
  error: "bad_request",
  message: "Invalid provider metadata payload",
} as const;

const resolveUpdatedAccountMetadata = (input: {
  account: ProviderAccountRecord;
  accountId: string | null;
  patch: Record<string, unknown> | null | undefined;
}): ProviderAccountMetadata | null | "invalid" => {
  if (input.patch === undefined) {
    return input.account.metadata;
  }

  if (input.patch === null) {
    return null;
  }

  const baseMetadata =
    input.account.metadata ??
    parseImportedProviderAccountMetadata({
      provider: input.account.provider,
      accountId: input.accountId,
      metadata: null,
    });

  const parsedMetadata = providerAccountMetadataSchema.safeParse({
    ...baseMetadata,
    ...input.patch,
    provider: input.account.provider,
  });

  if (!parsedMetadata.success) {
    return "invalid";
  }

  return parsedMetadata.data;
};

const toAdminAccountView = (account: ProviderAccountRecord) => ({
  id: account.id,
  provider: account.provider,
  label: account.label,
  accountId: account.accountId,
  isPrimary: account.isPrimary,
  enabled: account.enabled,
  metadata: account.metadata,
  expiresAt: account.expiresAt,
  lastRefreshAt: account.lastRefreshAt,
  lastRefreshStatus: account.lastRefreshStatus,
  needsReauthorization: needsReauthorization(account, Date.now()),
  createdAt: account.createdAt,
  updatedAt: account.updatedAt,
});

export const adminAccountsRoutes = new Hono()
  .get("/", async (context) => {
    const [{ accounts, reauthLinks, connectLinks }] = await Promise.all([
      listProviderAccountsWithLinks(db, Date.now()),
      providerAccountSnapshotsRestored(),
    ]);
    const quotas = peekProviderAccountQuotas(db, accounts);
    const profiles = peekProviderAccountProfiles(accounts);
    return context.json({
      accounts: accounts.map((account) => ({
        ...toAdminAccountView(account),
        reauthLink: reauthLinks.get(account.id) ?? null,
        quota: withLimitScopes(quotas.get(account.id) ?? null),
        profile: profiles.get(account.id) ?? null,
        claudeResets: describeClaudeResets(account),
        codexResets: describeCodexResets(account),
      })),
      providers: summarizeProviderStatuses(accounts),
      connectLinks,
    });
  })
  .get("/quotas", async (context) => {
    const [accounts] = await Promise.all([
      listProviderAccounts(db),
      providerAccountSnapshotsRestored(),
    ]);
    const quotas = await listProviderAccountQuotas(db, accounts);
    return context.json({
      quotas: Object.fromEntries(
        [...quotas].map(([id, quota]) => [id, withLimitScopes(quota)])
      ),
      profiles: Object.fromEntries(peekProviderAccountProfiles(accounts)),
      claudeResets: Object.fromEntries(
        accounts.map((account) => [account.id, describeClaudeResets(account)])
      ),
      codexResets: Object.fromEntries(
        accounts.map((account) => [account.id, describeCodexResets(account)])
      ),
    });
  })
  .get("/providers", async (context) => {
    const providerStatuses = await listProviderStatuses(db);
    return context.json({ providers: providerStatuses });
  })
  .patch(
    "/providers/:provider",
    zValidator("param", oauthProviderParamsSchema),
    zValidator("json", updateProviderStatusBodySchema),
    async (context) => {
      const { provider } = context.req.valid("param");
      const { enabled } = context.req.valid("json");
      const status = await setProviderAccountsEnabled(
        db,
        provider,
        enabled,
        Date.now()
      );
      return context.json({ provider: status, updated: true });
    }
  )
  .get(
    "/usage",
    zValidator("query", usageWindowQuerySchema),
    async (context) => {
      const query = context.req.valid("query");
      const { windowMs, now, since } = resolveUsageWindow(query.windowMs);

      const usage = summarizeProviderAccountUsage(
        await readUsageGroups(db, since)
      );

      return context.json({
        windowMs,
        since,
        now,
        usage,
      });
    }
  )
  .get(
    "/daily-tokens",
    zValidator("query", dailyTokensBatchQuerySchema),
    async (context) => {
      const { days, ids, provider } = context.req.valid("query");
      const now = Date.now();
      const accounts = await readDailyAccountUsage(db, {
        days,
        now,
        ...(ids ? { accountIds: ids } : {}),
        ...(provider ? { provider } : {}),
      });
      return context.json({ days, now, accounts });
    }
  )
  .get(
    "/:id/daily-tokens",
    zValidator("param", accountIdParamsSchema),
    zValidator("query", dailyTokensQuerySchema),
    async (context) => {
      const { id } = context.req.valid("param");
      const { days } = context.req.valid("query");
      const now = Date.now();
      const [account] = await readDailyAccountUsage(db, {
        days,
        now,
        accountIds: [id],
      });
      if (!account) {
        return context.json(accountNotFoundBody, 404);
      }
      return context.json({ days, now, ...account });
    }
  )
  .post(
    "/:id/tracking/codex/threads",
    zValidator("param", accountIdParamsSchema),
    zValidator("json", codexThreadUsageBodySchema),
    async (context) => {
      const { id } = context.req.valid("param");
      const { threadIds } = context.req.valid("json");
      const account = await findProviderAccountById(db, id);
      if (!account) {
        return context.json(accountNotFoundBody, 404);
      }
      if (account.provider !== "codex") {
        return context.json(
          { error: "bad_request", message: "Account is not a Codex account" },
          400
        );
      }
      const threads = await queryCodexThreadUsage(
        db,
        id,
        Array.from(new Set(threadIds))
      );
      return context.json({ threads: threads ?? [] });
    }
  )
  .post(
    "/:id/tracking/:provider/reset-credits/consume",
    zValidator("param", resetSpendParamsSchema),
    zValidator("json", resetSpendBodySchema),
    async (context) => {
      const { id, provider } = context.req.valid("param");
      const { resetId } = context.req.valid("json");
      const account = await findProviderAccountById(db, id);
      if (!account) {
        return context.json(accountNotFoundBody, 404);
      }
      if (account.provider !== provider) {
        return context.json(
          {
            error: "bad_request",
            message: `Account is not a ${provider} account`,
          },
          400
        );
      }
      try {
        const used = await spendSavedReset(db, id, resetId);
        // Limits read after this time show the reset's effect.
        return used
          ? context.json({ ...used, respondedAt: Date.now() })
          : context.json(accountNotFoundBody, 404);
      } catch (error) {
        if (error instanceof ResetSpendConflict) {
          return context.json(
            { error: "conflict", message: error.message },
            409
          );
        }
        if (error instanceof ResetSpendError) {
          return context.json(
            { error: "upstream_error", message: error.message },
            502
          );
        }
        throw error;
      }
    }
  )
  .get(
    "/:id/usage",
    zValidator("param", accountIdParamsSchema),
    zValidator("query", usageWindowQuerySchema),
    async (context) => {
      const { id } = context.req.valid("param");
      const query = context.req.valid("query");
      const { windowMs, now, since } = resolveUsageWindow(query.windowMs);

      const detail = await readProviderAccountUsageDetail(db, id, since);
      if (!detail) {
        return context.json(accountNotFoundBody, 404);
      }

      return context.json({
        windowMs,
        since,
        now,
        ...detail,
      });
    }
  )
  .patch(
    "/:id",
    zValidator("param", accountIdParamsSchema),
    zValidator("json", updateAccountBodySchema),
    async (context) => {
      const { id } = context.req.valid("param");
      const body = context.req.valid("json");

      const existing = await findProviderAccountById(db, id);
      if (!existing) {
        return context.json(accountNotFoundBody, 404);
      }

      const label = resolvePatchedValue(
        existing.label,
        normalizeEditableText(body.label)
      );
      const accountId = resolvePatchedValue(
        existing.accountId,
        normalizeEditableText(body.accountId)
      );

      const metadata = resolveUpdatedAccountMetadata({
        account: existing,
        accountId,
        patch: body.metadata,
      });

      if (metadata === "invalid") {
        return context.json(invalidMetadataBody, 400);
      }

      const updated = await updateProviderAccountProfile(db, id, {
        label,
        accountId,
        metadata,
        now: Date.now(),
      });

      if (updated === "account_id_conflict") {
        return context.json(
          {
            error: "conflict",
            message:
              "Another account for this provider already uses that account ID and user",
          },
          409
        );
      }

      if (!updated) {
        return context.json(accountNotFoundBody, 404);
      }

      return context.json({
        account: toAdminAccountView(updated),
        updated: true,
      });
    }
  )
  .delete(
    "/:id",
    zValidator("param", accountIdParamsSchema),
    async (context) => {
      const { id } = context.req.valid("param");
      const deleted = await deleteProviderAccount(db, id);

      if (!deleted) {
        return context.json(accountNotFoundBody, 404);
      }

      return context.json({ deleted: true });
    }
  )
  .post(
    "/:id/primary",
    zValidator("param", accountIdParamsSchema),
    async (context) => {
      const { id } = context.req.valid("param");
      const updated = await setPrimaryProviderAccount(db, id, Date.now());

      if (!updated) {
        return context.json(accountNotFoundBody, 404);
      }

      return context.json({ account: toAdminAccountView(updated) });
    }
  )
  .post(
    "/:id/refresh",
    zValidator("param", accountIdParamsSchema),
    async (context) => {
      const { id } = context.req.valid("param");
      if ((await findProviderAccountById(db, id))?.provider === "claude") {
        return context.json(
          {
            error: "bad_request",
            message:
              "Claude sign-ins are never refreshed; reauthorize the account to renew it",
          },
          400
        );
      }
      let account: Awaited<ReturnType<typeof refreshProviderAccount>>;
      try {
        account = await refreshProviderAccount(db, id, Date.now(), {
          force: true,
        });
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.includes("already in progress")
        ) {
          return context.json(
            {
              error: "conflict",
              message: "Provider account refresh is already in progress",
            },
            409
          );
        }

        throw error;
      }

      if (!account) {
        return context.json(accountNotFoundBody, 404);
      }
      expireProviderAccountTracking(account.id);

      return context.json({
        account: toAdminAccountView(account),
        refreshed: true,
      });
    }
  )
  .post(
    "/:id/reauth-link",
    zValidator("param", accountIdParamsSchema),
    async (context) => {
      const { id } = context.req.valid("param");
      const account = await findProviderAccountById(db, id);
      if (!account) {
        return context.json(accountNotFoundBody, 404);
      }
      const unsupported = reauthLinkUnsupportedReason(account);
      if (unsupported) {
        return context.json(
          { error: "bad_request", message: unsupported },
          400
        );
      }
      const { token, ...link } = await shareReauthLink(db, account, Date.now());
      const origin = resolveExternalRequestUrl(context.req.raw).origin;
      return context.json({
        reauthLink: { ...link, url: `${origin}/reauth/${token}` },
      });
    }
  )
  .delete(
    "/:id/reauth-link",
    zValidator("param", accountIdParamsSchema),
    async (context) => {
      const { id } = context.req.valid("param");
      const revoked = await revokeReauthLink(db, id, Date.now());
      return context.json({ revoked });
    }
  )
  .post(
    "/connect-links",
    zValidator("json", connectLinkBodySchema),
    async (context) => {
      const { token, ...link } = await shareConnectLink(
        db,
        context.req.valid("json"),
        Date.now()
      );
      const origin = resolveExternalRequestUrl(context.req.raw).origin;
      return context.json({
        connectLink: { ...link, url: `${origin}/connect/${token}` },
      });
    }
  )
  .delete(
    "/connect-links/:id",
    zValidator("param", accountIdParamsSchema),
    async (context) => {
      const { id } = context.req.valid("param");
      const revoked = await revokeConnectLink(db, id, Date.now());
      return context.json({ revoked });
    }
  )
  .post(
    "/:provider/oauth/start",
    zValidator("param", oauthProviderParamsSchema),
    zValidator("json", oauthStartBodySchema),
    async (context) => {
      const { provider } = context.req.valid("param");
      const body = context.req.valid("json");
      try {
        const result = await startProviderOAuth(
          db,
          provider,
          body.options ? { options: body.options } : {},
          Date.now()
        );
        return context.json(result);
      } catch (error) {
        if (error instanceof ProviderReauthorizationTargetError) {
          return context.json(
            { error: "bad_request", message: error.message },
            400
          );
        }
        throw error;
      }
    }
  )
  .post(
    "/:provider/oauth/complete",
    zValidator("param", oauthProviderParamsSchema),
    zValidator("json", oauthCompleteBodySchema),
    async (context) => {
      const { provider } = context.req.valid("param");
      const body = context.req.valid("json");
      if (provider === "claude" && !body.code) {
        return context.json(
          {
            error: "bad_request",
            message: `${provider} OAuth completion requires a code`,
          },
          400
        );
      }

      try {
        const account = await completeProviderOAuth(
          db,
          provider,
          {
            state: body.state,
            ...(body.code ? { code: body.code } : {}),
          },
          Date.now()
        );
        expireProviderAccountTracking(account.id);

        return context.json({ account: toAdminAccountView(account) });
      } catch (error) {
        if (error instanceof ProviderAccountReauthorizationConflict) {
          return context.json(
            { error: "conflict", message: error.message },
            409
          );
        }
        throw error;
      }
    }
  )
  .post(
    "/:provider/import",
    zValidator("param", oauthProviderParamsSchema),
    zValidator("json", importAccountBodySchema),
    async (context) => {
      const { provider } = context.req.valid("param");
      const body = context.req.valid("json");
      const explicitAccountId = body.accountId ?? null;

      let metadata: ProviderAccountMetadata;
      try {
        metadata = parseImportedProviderAccountMetadata({
          provider,
          accountId: explicitAccountId,
          metadata: body.metadata,
        });
      } catch (error) {
        return context.json(
          {
            error: "bad_request",
            message:
              error instanceof Error
                ? error.message
                : "Invalid provider metadata payload",
          },
          400
        );
      }
      // Imports renew the account of the same ChatGPT user, so the user comes
      // from the access token when the metadata leaves it out.
      if (metadata.provider === "codex" && !metadata.chatgptUserId) {
        metadata = {
          ...metadata,
          chatgptUserId: readCodexAccessTokenUserId(body.accessToken),
        };
      }

      const accountId = resolveImportedProviderAccountId(
        explicitAccountId,
        metadata
      );
      const now = Date.now();
      const expiresAt = toMillisecondsTimestamp(body.expiresAt);
      if (expiresAt <= now) {
        return context.json(
          {
            error: "bad_request",
            message: "expiresAt must be in the future",
          },
          400
        );
      }

      if (provider === "codex" && !body.refreshToken) {
        return context.json(
          {
            error: "bad_request",
            message: "Codex accounts require a refresh token",
          },
          400
        );
      }

      let account: ProviderAccountRecord;
      try {
        account = await importProviderAccount(
          db,
          provider,
          {
            accessToken: body.accessToken,
            refreshToken: body.refreshToken ?? null,
            expiresAt,
            accountId,
            ...(body.label === undefined ? {} : { label: body.label }),
            metadata,
          },
          now
        );
      } catch (error) {
        if (error instanceof ProviderAccountReauthorizationConflict) {
          return context.json(
            { error: "conflict", message: error.message },
            409
          );
        }
        throw error;
      }

      return context.json({
        account: toAdminAccountView(account),
        imported: true,
      });
    }
  );
