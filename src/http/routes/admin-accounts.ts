import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";

import { db } from "../../db";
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
  claimClaudeReset,
  describeClaudeResets,
  describeCodexResets,
  redeemCodexResetCredit,
  ResetSpendConflict,
  ResetSpendError,
} from "../../domain/providers/reset-spends";
import {
  reauthLinkUnsupportedReason,
  shareReauthLink,
} from "../../domain/providers/reauth-links";
import {
  listProviderAccountsWithReauthLinks,
  revokeReauthLink,
} from "../../db/repositories/reauth-links";
import { listProviderAccountDailyTokens } from "../../db/repositories/account-daily-tokens";
import {
  getProviderAccountUsageDetail,
  listProviderAccountUsageSummaries,
} from "../../db/repositories/account-usage";
import {
  deleteProviderAccount,
  findProviderAccountById,
  findProviderAccountRowById,
  listProviderAccounts,
  listProviderStatuses,
  summarizeProviderStatuses,
  setProviderAccountsEnabled,
  setPrimaryProviderAccount,
  toProviderAccountRecord,
  type ProviderAccountRecord,
  updateProviderAccountProfile,
  ProviderAccountReauthorizationConflict,
} from "../../db/repositories/provider-accounts";
import { providers } from "../../db/schema";
import { resolveCodexIdentity } from "../../providers/codex";
import {
  parseProviderAccountMetadataInput,
  type ProviderAccountMetadata,
} from "../../providers/metadata";
import { normalizeEditableText, resolvePatchedValue } from "../../utils/patch";
import { resolveUsageWindow, usageWindowQuerySchema } from "./usage-window";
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

const DAILY_TOKENS_DEFAULT_DAYS = 30;
const DAILY_TOKENS_MAX_DAYS = 90;

const dailyTokensDaysSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(DAILY_TOKENS_MAX_DAYS)
  .default(DAILY_TOKENS_DEFAULT_DAYS);

const dailyTokensQuerySchema = z.strictObject({
  days: dailyTokensDaysSchema,
});

const dailyTokensBatchQuerySchema = z.strictObject({
  days: dailyTokensDaysSchema,
  ids: z
    .string()
    .transform((value) =>
      Array.from(
        new Set(
          value
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        )
      )
    )
    .pipe(z.array(z.string().max(120)).min(1).max(50))
    .optional(),
  provider: z.enum(providers).optional(),
});

const accountNotFoundBody = {
  error: "not_found",
  message: "Account not found",
} as const;

const invalidMetadataBody = (error: z.ZodError) => {
  const issue = error.issues[0];
  return {
    error: "bad_request",
    message:
      issue?.code === "invalid_type"
        ? `metadata.${issue.path.join(".")} must be ${issue.expected} or null`
        : "Invalid provider metadata payload",
  };
};

const resolveUpdatedAccountIdentity = (
  account: ProviderAccountRecord,
  body: z.infer<typeof updateAccountBodySchema>
) => {
  const accountId = resolvePatchedValue(
    account.accountId,
    normalizeEditableText(body.accountId)
  );
  const metadata =
    body.metadata === null
      ? null
      : parseProviderAccountMetadataInput({
          provider: account.provider,
          accountId,
          metadata: { ...account.metadata, ...body.metadata },
        });
  if (account.provider !== "codex") {
    return { accountId, ...(body.metadata !== undefined && { metadata }) };
  }

  const identity = resolveCodexIdentity(account, { accountId, metadata });
  const codex = metadata?.provider === "codex" ? metadata : null;
  const chatgptUserId = codex?.chatgptUserId?.trim() || null;
  if (
    (account.accountId && !accountId) ||
    (account.accountUserId && !chatgptUserId)
  ) {
    throw new ProviderAccountReauthorizationConflict(
      "Cannot clear a known Codex workspace or user"
    );
  }
  return {
    accountId: identity.chatgptAccountId,
    metadata: codex && {
      ...codex,
      chatgptAccountId: identity.chatgptAccountId,
      chatgptUserId,
    },
  };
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
  createdAt: account.createdAt,
  updatedAt: account.updatedAt,
});

export const adminAccountsRoutes = new Hono()
  .get("/", async (context) => {
    const [{ accounts, reauthLinks }] = await Promise.all([
      listProviderAccountsWithReauthLinks(db, Date.now()),
      providerAccountSnapshotsRestored(),
    ]);
    const quotas = peekProviderAccountQuotas(db, accounts);
    const profiles = peekProviderAccountProfiles(accounts);
    return context.json({
      accounts: accounts.map((account) => ({
        ...toAdminAccountView(account),
        reauthLink: reauthLinks.get(account.id) ?? null,
        quota: quotas.get(account.id) ?? null,
        profile: profiles.get(account.id) ?? null,
        claudeResets: describeClaudeResets(account),
        codexResets: describeCodexResets(account),
      })),
      providers: summarizeProviderStatuses(accounts),
    });
  })
  .get("/quotas", async (context) => {
    const [accounts] = await Promise.all([
      listProviderAccounts(db),
      providerAccountSnapshotsRestored(),
    ]);
    const quotas = await listProviderAccountQuotas(db, accounts);
    return context.json({
      quotas: Object.fromEntries(quotas),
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

      const usage = await listProviderAccountUsageSummaries(db, since);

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
      const accounts = await listProviderAccountDailyTokens(db, {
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
      const [account] = await listProviderAccountDailyTokens(db, {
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
        const result =
          provider === "codex"
            ? await redeemCodexResetCredit(db, id, resetId)
            : await claimClaudeReset(db, id, resetId);
        // Limits read after this time show the spend's effect.
        return result
          ? context.json({ result, respondedAt: Date.now() })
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

      const detail = await getProviderAccountUsageDetail(db, id, since);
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

      const existing = await findProviderAccountRowById(db, id);
      if (!existing) {
        return context.json(accountNotFoundBody, 404);
      }

      let updated;
      try {
        const editsIdentity =
          body.accountId !== undefined || body.metadata !== undefined;
        updated = await updateProviderAccountProfile(db, id, {
          label: normalizeEditableText(body.label),
          ...(editsIdentity && {
            expected: existing,
            ...resolveUpdatedAccountIdentity(
              toProviderAccountRecord(existing),
              body
            ),
          }),
          now: Date.now(),
        });
      } catch (error) {
        if (error instanceof z.ZodError) {
          return context.json(invalidMetadataBody(error), 400);
        }
        if (error instanceof ProviderAccountReauthorizationConflict) {
          return context.json(
            { error: "conflict", message: error.message },
            409
          );
        }
        throw error;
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
      const result = await deleteProviderAccount(db, id);

      if (result === "pinned") {
        return context.json(
          {
            error: "conflict",
            message:
              "API keys are pinned to this account. Reassign or unpin them first, including expired and revoked keys.",
          },
          409
        );
      }

      if (result === "not_found") {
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
      const accountId = body.accountId ?? null;

      let metadata: ProviderAccountMetadata;
      try {
        metadata = parseProviderAccountMetadataInput({
          provider,
          accountId,
          metadata: body.metadata,
        });
      } catch (error) {
        if (error instanceof z.ZodError) {
          return context.json(invalidMetadataBody(error), 400);
        }
        throw error;
      }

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
            ...(body.label !== undefined ? { label: body.label } : {}),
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
