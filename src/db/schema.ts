import { sql } from "drizzle-orm";
import {
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
  type AnySQLiteColumn,
} from "drizzle-orm/sqlite-core";

export const providers = ["codex", "claude"] as const;
export type Provider = (typeof providers)[number];

export const providerAccounts = sqliteTable(
  "provider_accounts",
  {
    id: text("id").primaryKey(),
    provider: text("provider", { enum: providers }).notNull(),
    label: text("label"),
    accountId: text("account_id"),
    isPrimary: integer("is_primary", { mode: "boolean" })
      .notNull()
      .default(false),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    accessToken: text("access_token").notNull(),
    refreshToken: text("refresh_token"),
    refreshLockToken: text("refresh_lock_token"),
    refreshLockExpiresAt: integer("refresh_lock_expires_at", {
      mode: "number",
    }),
    expiresAt: integer("expires_at", { mode: "number" }).notNull(),
    metadataJson: text("metadata_json"),
    lastRefreshAt: integer("last_refresh_at", { mode: "number" }),
    lastRefreshStatus: text("last_refresh_status"),
    refreshRetryAt: integer("refresh_retry_at", { mode: "number" }),
    createdAt: integer("created_at", { mode: "number" }).notNull(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull(),
    // The ChatGPT user signed in to the account_id workspace, since team
    // members share the workspace ID; '' when unknown.
    accountUserId: text("account_user_id")
      .notNull()
      .generatedAlwaysAs(
        sql`coalesce(case when json_valid(metadata_json) then json_extract(metadata_json, '$.chatgptUserId') end, '')`,
        { mode: "virtual" }
      ),
    // The Claude user and organization, null unless both are known. Older rows
    // kept the user in account_id.
    claudeIdentity: text("claude_identity").generatedAlwaysAs(
      sql`case when provider = 'claude' and json_valid(metadata_json) then coalesce(nullif(json_extract(metadata_json, '$.accountUuid'), ''), nullif(account_id, '')) || '/' || nullif(json_extract(metadata_json, '$.organizationUuid'), '') end`,
      { mode: "virtual" }
    ),
  },
  (table) => [
    index("provider_accounts_provider_idx").on(table.provider),
    index("provider_accounts_enabled_idx").on(table.provider, table.enabled),
    index("provider_accounts_primary_idx").on(table.provider, table.isPrimary),
    uniqueIndex("provider_accounts_primary_unique")
      .on(table.provider)
      .where(sql`${table.isPrimary} = 1`),
    uniqueIndex("provider_accounts_provider_account_unique")
      .on(table.provider, table.accountId, table.accountUserId)
      .where(sql`${table.accountId} is not null`),
    uniqueIndex("provider_accounts_claude_identity_unique").on(
      table.claudeIdentity
    ),
  ]
);

export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    key: text("key").notNull(),
    modelsDiscoveryToken: text("models_discovery_token"),
    label: text("label"),
    providerScopeJson: text("provider_scope_json"),
    modelScopeJson: text("model_scope_json"),
    accountScopeJson: text("account_scope_json"),
    expiresAt: integer("expires_at", { mode: "number" }),
    revokedAt: integer("revoked_at", { mode: "number" }),
    createdAt: integer("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("api_keys_key_unique").on(table.key),
    uniqueIndex("api_keys_models_discovery_token_unique").on(
      table.modelsDiscoveryToken
    ),
  ]
);

export const oauthStates = sqliteTable("oauth_states", {
  state: text("state").primaryKey(),
  provider: text("provider", { enum: providers }).notNull(),
  pkceVerifier: text("pkce_verifier"),
  metadataJson: text("metadata_json"),
  expiresAt: integer("expires_at", { mode: "number" }).notNull(),
});

// Both usage tables count the same things, per minute and per quarter hour.
const usageKeyColumns = {
  bucketStart: integer("bucket_start", { mode: "number" }).notNull(),
  apiKeyId: text("api_key_id").notNull(),
  providerAccountId: text("provider_account_id").notNull(),
  provider: text("provider", { enum: providers }).notNull(),
  endpoint: text("endpoint").notNull(),
  model: text("model").notNull().default(""),
};

const usageCounterColumns = {
  requestCount: integer("request_count", { mode: "number" })
    .notNull()
    .default(0),
  successCount: integer("success_count", { mode: "number" })
    .notNull()
    .default(0),
  clientErrorCount: integer("client_error_count", { mode: "number" })
    .notNull()
    .default(0),
  serverErrorCount: integer("server_error_count", { mode: "number" })
    .notNull()
    .default(0),
  authErrorCount: integer("auth_error_count", { mode: "number" })
    .notNull()
    .default(0),
  rateLimitCount: integer("rate_limit_count", { mode: "number" })
    .notNull()
    .default(0),
  proxyErrorCount: integer("proxy_error_count", { mode: "number" })
    .notNull()
    .default(0),
  upstreamErrorCount: integer("upstream_error_count", { mode: "number" })
    .notNull()
    .default(0),
  totalLatencyMs: integer("total_latency_ms", { mode: "number" })
    .notNull()
    .default(0),
  maxLatencyMs: integer("max_latency_ms", { mode: "number" })
    .notNull()
    .default(0),
  inputTokens: integer("input_tokens", { mode: "number" }).notNull().default(0),
  outputTokens: integer("output_tokens", { mode: "number" })
    .notNull()
    .default(0),
  cacheReadTokens: integer("cache_read_tokens", { mode: "number" })
    .notNull()
    .default(0),
  cacheWriteTokens: integer("cache_write_tokens", { mode: "number" })
    .notNull()
    .default(0),
  // Tokens re-paid on main-turn prompt-cache misses.
  cacheRepaidTokens: integer("cache_repaid_tokens", { mode: "number" })
    .notNull()
    .default(0),
  // Re-paid tokens by miss reason group (see PROMPT_CACHE_MISS_GROUPS), for
  // main turns and for subagent or side requests.
  cacheRepaidMainAccountTokens: integer("cache_repaid_main_account_tokens", {
    mode: "number",
  })
    .notNull()
    .default(0),
  cacheRepaidMainExpiredTokens: integer("cache_repaid_main_expired_tokens", {
    mode: "number",
  })
    .notNull()
    .default(0),
  cacheRepaidMainChangedTokens: integer("cache_repaid_main_changed_tokens", {
    mode: "number",
  })
    .notNull()
    .default(0),
  cacheRepaidMainUnknownTokens: integer("cache_repaid_main_unknown_tokens", {
    mode: "number",
  })
    .notNull()
    .default(0),
  cacheRepaidSideAccountTokens: integer("cache_repaid_side_account_tokens", {
    mode: "number",
  })
    .notNull()
    .default(0),
  cacheRepaidSideExpiredTokens: integer("cache_repaid_side_expired_tokens", {
    mode: "number",
  })
    .notNull()
    .default(0),
  cacheRepaidSideChangedTokens: integer("cache_repaid_side_changed_tokens", {
    mode: "number",
  })
    .notNull()
    .default(0),
  cacheRepaidSideUnknownTokens: integer("cache_repaid_side_unknown_tokens", {
    mode: "number",
  })
    .notNull()
    .default(0),
  lastRequestAt: integer("last_request_at", { mode: "number" }).notNull(),
};

type UsageAmountColumns = Record<
  | "requestCount"
  | "inputTokens"
  | "outputTokens"
  | "cacheReadTokens"
  | "cacheWriteTokens",
  AnySQLiteColumn
>;

// Grows with everything that is added to a usage row.
export const usageAmount = (table: UsageAmountColumns) =>
  sql`${table.requestCount} + ${table.inputTokens} + ${table.outputTokens} + ${table.cacheReadTokens} + ${table.cacheWriteTokens}`;

// SQLite only uses the index on these minutes for this exact condition.
export const isMissingFromQuarterHours = (
  table: UsageAmountColumns & { rolledUpAmount: AnySQLiteColumn }
) => sql`${table.rolledUpAmount} <> ${usageAmount(table)}`;

export const requestUsageBuckets = sqliteTable(
  "request_usage_buckets",
  {
    ...usageKeyColumns,
    ...usageCounterColumns,
    // Null in rows written before these columns existed.
    inputTotalTokens: integer("input_total_tokens", { mode: "number" }),
    reasoningTokens: integer("reasoning_tokens", { mode: "number" }),
    totalTokens: integer("total_tokens", { mode: "number" }),
    // The part of usageAmount that is also in usage_quarter_hours. A server
    // that only writes this table leaves it behind.
    rolledUpAmount: integer("rolled_up_amount", { mode: "number" })
      .notNull()
      .default(0),
  },
  (table) => [
    primaryKey({
      columns: [
        table.bucketStart,
        table.apiKeyId,
        table.providerAccountId,
        table.provider,
        table.endpoint,
        table.model,
      ],
    }),
    index("request_usage_buckets_key_bucket_idx").on(
      table.apiKeyId,
      table.bucketStart
    ),
    index("request_usage_buckets_account_bucket_idx").on(
      table.providerAccountId,
      table.bucketStart
    ),
    index("request_usage_buckets_bucket_idx").on(table.bucketStart),
    // Holds only the minutes missing from usage_quarter_hours.
    index("request_usage_buckets_not_rolled_up_idx")
      .on(table.bucketStart)
      .where(isMissingFromQuarterHours(table)),
  ]
);

// request_usage_buckets summed into UTC quarter hours, written in the same
// batch. Every time zone's midnight falls on a quarter hour, so these add up
// to local days.
export const usageQuarterHours = sqliteTable(
  "usage_quarter_hours",
  {
    ...usageKeyColumns,
    ...usageCounterColumns,
    inputTotalTokens: integer("input_total_tokens", { mode: "number" })
      .notNull()
      .default(0),
    reasoningTokens: integer("reasoning_tokens", { mode: "number" })
      .notNull()
      .default(0),
    totalTokens: integer("total_tokens", { mode: "number" })
      .notNull()
      .default(0),
  },
  (table) => [
    primaryKey({
      columns: [
        table.bucketStart,
        table.apiKeyId,
        table.providerAccountId,
        table.provider,
        table.endpoint,
        table.model,
      ],
    }),
    // Servers that don't know this table also delete keys.
    foreignKey({
      columns: [table.apiKeyId],
      foreignColumns: [apiKeys.id],
    }).onDelete("cascade"),
    index("usage_quarter_hours_key_bucket_idx").on(
      table.apiKeyId,
      table.bucketStart
    ),
    index("usage_quarter_hours_account_bucket_idx").on(
      table.providerAccountId,
      table.bucketStart
    ),
  ]
);

// The last usage batch each server process committed, so a batch sent again
// after a lost response isn't counted twice.
export const usageWriters = sqliteTable("usage_writers", {
  id: text("id").primaryKey(),
  sequence: integer("sequence", { mode: "number" }).notNull(),
  updatedAt: integer("updated_at", { mode: "number" }).notNull(),
});

const resetSpendStatuses = [
  "pending",
  "completed",
  "failed",
  "expired",
] as const;

// One row per reset spend, written before the request is sent. At most one
// spend per account is pending, across every process sharing the database.
export const resetSpends = sqliteTable(
  "reset_spends",
  {
    requestId: text("request_id").primaryKey(),
    provider: text("provider", { enum: providers }).notNull(),
    providerAccountId: text("provider_account_id")
      .notNull()
      .references(() => providerAccounts.id, { onDelete: "cascade" }),
    itemId: text("item_id").notNull(),
    status: text("status", { enum: resetSpendStatuses }).notNull(),
    createdAt: integer("created_at", { mode: "number" }).notNull(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("reset_spends_pending_unique")
      .on(table.providerAccountId)
      .where(sql`${table.status} = 'pending'`),
  ]
);

// A link someone without admin access can open to sign in: a reauthorize link
// renews the account in provider_account_id, and a connect link, which has
// none, adds a new account with its provider and label. Only the SHA-256 of
// the token is stored. oauth_state is the sign-in flow the link last started;
// completion only ever uses that flow.
export const accountLinks = sqliteTable(
  "reauth_links",
  {
    id: text("id").primaryKey(),
    providerAccountId: text("provider_account_id").references(
      () => providerAccounts.id,
      { onDelete: "cascade" }
    ),
    provider: text("provider", { enum: providers }),
    label: text("label"),
    tokenHash: text("token_hash").notNull(),
    oauthState: text("oauth_state"),
    // Until then, one server process is polling this link's device sign-in.
    pollingUntil: integer("polling_until", { mode: "number" }),
    failedAttempts: integer("failed_attempts", { mode: "number" })
      .notNull()
      .default(0),
    // Why the last sign-in failed, as shown on the link's page.
    lastError: text("last_error"),
    expiresAt: integer("expires_at", { mode: "number" }).notNull(),
    usedAt: integer("used_at", { mode: "number" }),
    revokedAt: integer("revoked_at", { mode: "number" }),
    createdAt: integer("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("reauth_links_token_hash_unique").on(table.tokenHash),
    uniqueIndex("reauth_links_open_unique")
      .on(table.providerAccountId)
      .where(sql`${table.usedAt} is null and ${table.revokedAt} is null`),
  ]
);

// The last known profile and limits per account, kept out of
// provider_accounts so these frequent writes never clear the proxy's routing
// lookups. account_identity is the provider account ID the data belongs to.
export const providerAccountSnapshots = sqliteTable(
  "provider_account_snapshots",
  {
    providerAccountId: text("provider_account_id")
      .primaryKey()
      .references(() => providerAccounts.id, { onDelete: "cascade" }),
    accountIdentity: text("account_identity").notNull().default(""),
    profileJson: text("profile_json"),
    profileFetchedAt: integer("profile_fetched_at", { mode: "number" }),
    quotaJson: text("quota_json"),
    quotaFetchedAt: integer("quota_fetched_at", { mode: "number" }),
    lastError: text("last_error"),
    lastErrorStatus: integer("last_error_status", { mode: "number" }),
    updatedAt: integer("updated_at", { mode: "number" }).notNull(),
  }
);

export type WeeklyWindow = {
  family: string;
  used: number;
  reset: number | null;
};

// One observation holds all the weekly windows reported together by an account.
export const capacitySamples = sqliteTable(
  "capacity_samples",
  {
    providerAccountId: text("provider_account_id")
      .notNull()
      .references(() => providerAccounts.id, { onDelete: "cascade" }),
    accountIdentity: text("account_identity").notNull(),
    bucketStart: integer("bucket_start").notNull(),
    observedAt: integer("observed_at").notNull(),
    windows: text("windows", { mode: "json" })
      .$type<WeeklyWindow[]>()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.providerAccountId,
        table.accountIdentity,
        table.bucketStart,
      ],
    }),
    index("capacity_samples_expiry_idx").on(table.bucketStart),
  ]
);
