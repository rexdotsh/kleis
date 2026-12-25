import type { Database } from "../../db";
import {
  listProviderAccountsWithSnapshots,
  type ProviderAccountSnapshotRow,
} from "../../db/repositories/provider-account-snapshots";
import {
  findProviderAccountById,
  listProviderAccounts,
  type ProviderAccountRecord,
} from "../../db/repositories/provider-accounts";
import {
  type CodexAccounts,
  type CodexResetCredits,
  fetchCodexAccounts,
  fetchCodexResetCredits,
  fetchCodexThreadUsage,
  fetchCodexUsageProfile,
  fetchCodexUsageStatus,
} from "../../providers/account-tracking/codex";
import {
  type ClaudeAccountProfile,
  type ClaudeSubscriptionPlan,
  type ClaudeSubscriptionUsage,
  fetchClaudeAccountProfile,
  fetchClaudeSubscriptionUsage,
} from "../../providers/account-tracking/claude";
import {
  type ClaudeResetLimitType,
  type ClaudeResetLimitUsage,
  type ClaudeResetStatus,
  claudeResetLimitTypes,
} from "../../providers/account-tracking/claude-resets";
import { AccountTrackingHttpError } from "../../providers/account-tracking/http";
import {
  type LiveLimits,
  mergeClaudeLiveLimits,
  mergeCodexLiveLimits,
  normalizeCodexPollResets,
  selectLiveLimitsForPoll,
} from "../../providers/account-tracking/live-limits";
import { errorLogFields, logWarn } from "../../utils/log";
import type {
  AccountSnapshotStore,
  QuotaSignature,
} from "./account-snapshot-store";
import {
  refreshProviderAccount,
  refreshProviderAccountAfterAuthFailure,
} from "./provider-service";

const CACHE_MS = 60_000;
const CLAUDE_CACHE_MS = 3 * 60_000;
const CLAUDE_RATE_LIMIT_BACKOFF_MS = [2, 4, 8, 15].map(
  (minutes) => minutes * 60_000
);
const PROFILE_CACHE_MS = 24 * 60 * 60 * 1000;
const PROFILE_CACHE_JITTER_MS = 60 * 60 * 1000;
const PROFILE_RETRY_MS = 5 * 60 * 1000;
const TOKEN_EXPIRY_MARGIN_MS = 60_000;
const CONFIRMING_READ_DELAY_MS = 5000;

export type TrackingAccount = ProviderAccountRecord & {
  provider: "codex" | "claude";
};

type CodexTrackingData = {
  provider: "codex";
  status?: Awaited<ReturnType<typeof fetchCodexUsageStatus>>;
  // When the usage endpoint last reported every limit; traffic reports some.
  statusObservedAt?: number;
  // When the credits were read; unknown reads count as older than any spend.
  resetCredits?: CodexResetCredits & { observedAt?: number };
  profile?: Awaited<ReturnType<typeof fetchCodexUsageProfile>>;
};

// Saved limit resets keep their own read time: limits from proxied traffic
// refresh the quota, never the resets.
export type ClaudeResetCredits = {
  observedAt: number;
  credential: string;
  status: ClaudeResetStatus;
};

type ClaudeTrackingData = {
  provider: "claude";
  plan?: ClaudeSubscriptionPlan | null;
  subscription?: ClaudeSubscriptionUsage;
  resetCredits?: ClaudeResetCredits;
};

type TrackingData = CodexTrackingData | ClaudeTrackingData;

export type AccountQuota = {
  fetchedAt: number | null;
  error: string | null;
  errorStatus: number | null;
  // "traffic" when the limits were last read from a proxied response. Not
  // persisted: limits restored after a restart report null.
  source: "poll" | "traffic" | null;
  data: TrackingData;
};

type QuotaEntry = {
  expiresAt: number;
  credential: string;
  quota: AccountQuota;
};
const cache = new Map<string, QuotaEntry>();

const credentialBinding = (account: ProviderAccountRecord): string =>
  Bun.CryptoHasher.hash("sha256", account.accessToken, "hex");

// Polls and proxied responses can finish out of order. Each attempt collects
// traffic readings for its own credential and generation to reconcile windows.
type LiveReading = { limits: LiveLimits; observedAt: number };
const liveDuringPoll = new Map<
  string,
  {
    credential: string;
    generation: number;
    startedAt: number;
    readings: LiveReading[];
  }
>();

let snapshots: AccountSnapshotStore | null = null;
let snapshotsRestored: Promise<void> = Promise.resolve();

// Anthropic rate-limits the usage endpoint per client, not per account: one
// 429 pauses usage checks for every Claude account, backing off until a check
// succeeds again. Retry-After is usually 0, so it can't be relied on.
const claudeRateLimit = { strikes: 0, until: 0 };

const noteClaudeUsageResult = (errors: unknown[]): void => {
  if (errors.some((error) => errorStatus(error) === 429)) {
    const backoff =
      CLAUDE_RATE_LIMIT_BACKOFF_MS[
        Math.min(
          claudeRateLimit.strikes,
          CLAUDE_RATE_LIMIT_BACKOFF_MS.length - 1
        )
      ] ?? CACHE_MS;
    claudeRateLimit.strikes++;
    claudeRateLimit.until =
      Date.now() + Math.max(backoff, cacheDuration(errors));
  } else if (!errors.length) {
    claudeRateLimit.strikes = 0;
    claudeRateLimit.until = 0;
  }
};
const inFlight = new Map<string, Promise<AccountQuota | null>>();
const generations = new Map<string, number>();

// Lookups per account, counting invalidated ones that are still running.
let lookupCount = 0;
const lookups = new Map<string, { last: number; running: number }>();

export const isTrackingAccount = (
  account: ProviderAccountRecord
): account is TrackingAccount =>
  account.provider === "codex" || account.provider === "claude";

const errorMessage = (error: unknown): string => {
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return "Account tracking request timed out";
  }
  // Shown in the admin UI and stored, so database errors lose their query
  // parameters.
  return error instanceof Error
    ? errorLogFields(error).errorMessage
    : "Account tracking failed";
};

const errorStatus = (error: unknown): number | null =>
  error instanceof AccountTrackingHttpError ? error.status : null;

const cacheDuration = (errors: unknown[]): number =>
  Math.max(
    CACHE_MS,
    ...errors.map((error) =>
      error instanceof AccountTrackingHttpError ? (error.retryAfterMs ?? 0) : 0
    )
  );

export const resolveAccount = async (
  database: Database,
  account: TrackingAccount
): Promise<TrackingAccount | null> => {
  if (account.expiresAt > Date.now() + TOKEN_EXPIRY_MARGIN_MS) {
    return account;
  }
  const refreshed = await refreshProviderAccount(
    database,
    account.id,
    Date.now(),
    { force: true }
  );
  return refreshed && isTrackingAccount(refreshed) ? refreshed : null;
};

const replaceRejectedAccount = async (
  database: Database,
  account: TrackingAccount
): Promise<TrackingAccount | null> => {
  const refreshed = await refreshProviderAccountAfterAuthFailure(
    database,
    account.id,
    account.accessToken
  );
  return refreshed &&
    refreshed.accessToken !== account.accessToken &&
    isTrackingAccount(refreshed)
    ? refreshed
    : null;
};

export const retryAfter401 = async <T>(
  database: Database,
  account: TrackingAccount,
  operation: (current: TrackingAccount) => Promise<T>
): Promise<T> => {
  try {
    return await operation(account);
  } catch (error) {
    if (errorStatus(error) !== 401) {
      throw error;
    }
    const refreshed = await replaceRejectedAccount(database, account);
    if (!refreshed) {
      throw error;
    }
    return operation(refreshed);
  }
};

const codexFetchers = [
  ["status", fetchCodexUsageStatus],
  ["resetCredits", fetchCodexResetCredits],
  ["profile", fetchCodexUsageProfile],
] as const;

const fetchCodexData = async (account: TrackingAccount) => {
  const observedAt = Date.now();
  const results = await Promise.allSettled(
    codexFetchers.map(([, fetcher]) =>
      fetcher(account.accessToken, account.accountId)
    )
  );
  const data: CodexTrackingData = { provider: "codex" };
  const errors: unknown[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      Object.assign(data, {
        [codexFetchers[index]?.[0] ?? "status"]: result.value,
      });
    } else {
      errors.push(result.reason);
    }
  }
  if (data.status) {
    data.status = normalizeCodexPollResets(data.status, observedAt);
    data.statusObservedAt = observedAt;
  }
  if (data.resetCredits) data.resetCredits.observedAt = observedAt;
  return { data, errors };
};

export type CodexAccountProfile = {
  planType: string | null;
  workspacePlanType: string | null;
  workspaceName: string | null;
  structure: string | null;
  role: string | null;
  displayName: string | null;
  username: string | null;
};

export type AccountProfile =
  | ({ provider: "claude" } & ClaudeAccountProfile)
  | ({ provider: "codex" } & CodexAccountProfile);

type ProfileEntry = {
  profile: AccountProfile | null;
  fetchedAt: number | null;
  error: string | null;
  expiresAt: number;
  // The token response's organization when the profile was looked up; a
  // different one means the account moved and the profile is out of date.
  organizationKey: string | null;
  lookupCredential: string | null;
};

// Plans and profiles rarely change, so they are looked up once a day (spread
// over an hour so accounts don't all come due together), and the last lookup
// survives restarts through the snapshot table. A failed lookup keeps the last
// known profile and never fails the usage sync.
const profiles = new Map<string, ProfileEntry>();

const profileExpiry = (fetchedAt: number): number =>
  fetchedAt + PROFILE_CACHE_MS - Math.random() * PROFILE_CACHE_JITTER_MS;

const claudeOrganizationKey = (account: TrackingAccount): string | null => {
  const metadata = account.metadata;
  if (metadata?.provider !== "claude" || !metadata.organizationUuid) {
    return null;
  }
  return `${metadata.organizationUuid}|${metadata.organizationName ?? ""}|${metadata.accountUuid ?? ""}`;
};

const profileOrganizationKey = (
  profile: AccountProfile | null
): string | null =>
  profile?.provider === "claude" && profile.organizationUuid
    ? `${profile.organizationUuid}|${profile.organizationName ?? ""}|${profile.accountUuid ?? ""}`
    : null;

const getClaudeProfile = async (
  account: TrackingAccount
): Promise<ClaudeAccountProfile | null> => {
  const key = quotaKey(account);
  const cached = profiles.get(key);
  const previous =
    cached?.profile?.provider === "claude" ? cached.profile : null;
  const organizationKey = claudeOrganizationKey(account);
  const credential = credentialBinding(account);
  const organizationChanged =
    organizationKey !== null && cached?.organizationKey !== organizationKey;
  if (
    cached &&
    cached.expiresAt > Date.now() &&
    !organizationChanged &&
    cached.lookupCredential === credential
  ) {
    return previous;
  }
  try {
    const profile: AccountProfile = {
      provider: "claude",
      ...(await fetchClaudeAccountProfile(account.accessToken, previous)),
    };
    const fetchedAt = Date.now();
    profiles.set(key, {
      profile,
      fetchedAt,
      error: null,
      expiresAt: profileExpiry(fetchedAt),
      organizationKey: organizationKey ?? profileOrganizationKey(profile),
      lookupCredential: credential,
    });
    snapshots?.recordProfile(account, profile, fetchedAt);
    return profile;
  } catch (error) {
    logWarn("claude_account_plan_fetch_failed", {
      provider: account.provider,
      status: errorStatus(error),
      providerAccountId: account.id,
      ...errorLogFields(error),
    });
    profiles.set(key, {
      profile: cached?.profile ?? null,
      fetchedAt: cached?.fetchedAt ?? null,
      error: errorMessage(error),
      expiresAt:
        Date.now() + Math.max(PROFILE_RETRY_MS, cacheDuration([error])),
      organizationKey: organizationKey ?? cached?.organizationKey ?? null,
      lookupCredential: credential,
    });
    return previous;
  }
};

const pickCodexAccount = (
  accounts: CodexAccounts,
  accountId: string | null
): CodexAccounts["accounts"][number] | null =>
  accounts.accounts.find((entry) => entry.id === accountId) ??
  (accountId
    ? null
    : (accounts.accounts.find(
        (entry) => entry.id === accounts.defaultAccountId
      ) ?? null));

const emptyCodexProfile: CodexAccountProfile = {
  planType: null,
  workspacePlanType: null,
  workspaceName: null,
  structure: null,
  role: null,
  displayName: null,
  username: null,
};

// /wham/usage reports the plan on every sync; when it differs from the stored
// one the workspace is looked up again instead of waiting for the daily check.
// The name and username come with the usage profile, at no extra cost.
const updateCodexProfile = async (
  account: TrackingAccount,
  data: CodexTrackingData
): Promise<void> => {
  const key = quotaKey(account);
  const cached = profiles.get(key);
  const previous =
    cached?.profile?.provider === "codex" ? cached.profile : null;
  const usagePlan = data.status?.planType ?? null;
  let next: CodexAccountProfile = previous ?? emptyCodexProfile;
  let fetchedAt = cached?.fetchedAt ?? null;
  let expiresAt = cached?.expiresAt ?? 0;
  let profileError = cached?.error ?? null;
  const planChanged =
    usagePlan !== null && previous !== null && previous.planType !== usagePlan;
  if (expiresAt <= Date.now() || planChanged) {
    try {
      const entry = pickCodexAccount(
        await fetchCodexAccounts(account.accessToken, account.accountId),
        account.accountId
      );
      next = {
        ...next,
        workspacePlanType: entry?.planType ?? null,
        workspaceName: entry?.name ?? null,
        structure: entry?.structure ?? null,
        role: entry?.role ?? null,
      };
      fetchedAt = Date.now();
      expiresAt = profileExpiry(fetchedAt);
      profileError = null;
    } catch (error) {
      profileError = errorMessage(error);
      logWarn("codex_account_profile_fetch_failed", {
        provider: account.provider,
        status: errorStatus(error),
        providerAccountId: account.id,
        ...errorLogFields(error),
      });
      expiresAt =
        Date.now() + Math.max(PROFILE_RETRY_MS, cacheDuration([error]));
    }
  }
  next = {
    ...next,
    planType: usagePlan ?? next.planType,
    displayName: data.profile?.displayName ?? next.displayName,
    username: data.profile?.username ?? next.username,
  };
  const profile: AccountProfile = { provider: "codex", ...next };
  profiles.set(key, {
    profile,
    fetchedAt,
    error: profileError,
    expiresAt,
    organizationKey: null,
    lookupCredential: null,
  });
  if (
    fetchedAt !== (cached?.fetchedAt ?? null) ||
    JSON.stringify(profile) !== JSON.stringify(cached?.profile ?? null)
  ) {
    snapshots?.recordProfile(account, profile, fetchedAt);
  }
};

// Tokens without user:profile, such as those from `claude setup-token`, can
// only call the API: Claude answers the usage and profile lookups with 403.
const canReadClaudeUsage = (account: TrackingAccount): boolean => {
  const scope =
    account.metadata?.provider === "claude" ? account.metadata.scope : null;
  return scope === null || scope.split(" ").includes("user:profile");
};

const fetchAccountData = async (
  database: Database,
  account: TrackingAccount,
  now: number,
  observeUsage: (current: TrackingAccount) => LiveReading[]
): Promise<{
  data: TrackingData;
  errors: unknown[];
  live?: LiveReading[];
  usageUnreadable?: boolean;
}> => {
  if (account.provider === "claude") {
    if (!canReadClaudeUsage(account)) {
      return {
        data: { provider: "claude" },
        errors: [],
        usageUnreadable: true,
      };
    }
    const plan = getClaudeProfile(account).then(
      (profile) => profile?.plan ?? null
    );
    try {
      const { usage, resets, credential, live } = await retryAfter401(
        database,
        account,
        async (current) => {
          const live = observeUsage(current);
          return {
            ...(await fetchClaudeSubscriptionUsage(current.accessToken)),
            credential: credentialBinding(current),
            live,
          };
        }
      );
      return {
        data: {
          provider: "claude",
          plan: await plan,
          subscription: usage,
          ...(resets && {
            resetCredits: { observedAt: now, credential, status: resets },
          }),
        },
        errors: [],
        live,
      };
    } catch (error) {
      return {
        data: { provider: "claude", plan: await plan },
        ...(errorStatus(error) === 403
          ? { errors: [], usageUnreadable: true }
          : { errors: [error] }),
      };
    }
  }

  let current = account;
  let live = observeUsage(account);
  let result = await fetchCodexData(account);
  if (result.errors.some((error) => errorStatus(error) === 401)) {
    const refreshed = await replaceRejectedAccount(database, account);
    if (refreshed) {
      current = refreshed;
      live = observeUsage(refreshed);
      result = await fetchCodexData(refreshed);
    }
  }
  await updateCodexProfile(current, result.data);
  return { ...result, live };
};

// A failed check keeps whatever the last successful one returned, with its
// original time, so a transient failure never blanks the limits.
const toQuota = (
  data: TrackingData,
  errors: unknown[],
  now: number,
  previous?: AccountQuota
): AccountQuota => ({
  fetchedAt: errors.length ? (previous?.fetchedAt ?? null) : now,
  error: errors.length ? errors.map(errorMessage).join("; ") : null,
  errorStatus:
    errors.map(errorStatus).find((status) => status !== null) ?? null,
  source: errors.length ? (previous?.source ?? null) : "poll",
  data:
    errors.length && previous?.data.provider === data.provider
      ? ({ ...previous.data, ...data } as TrackingData)
      : data,
});

// Quotas belong to the provider identity, so a row whose OAuth identity changes
// never reuses another identity's snapshot or pending lookup.
const quotaKey = (account: TrackingAccount): string =>
  `${account.id}:${account.accountId ?? ""}`;

const nextGeneration = (key: string): number => {
  const generation = (generations.get(key) ?? 0) + 1;
  generations.set(key, generation);
  return generation;
};

const dropCachedResetCredits = (key: string): void => {
  const entry = cache.get(key);
  if (entry?.quota.data.resetCredits) {
    const { resetCredits: _dropped, ...data } = entry.quota.data;
    cache.set(key, {
      ...entry,
      quota: { ...entry.quota, data: data as TrackingData },
    });
  }
};

const fetchProviderAccountQuota = async (
  database: Database,
  stored: TrackingAccount,
  key: string,
  generation: number
): Promise<AccountQuota | null> => {
  const now = Date.now();
  let credential = credentialBinding(stored);
  // Failed polls keep the last published limits, including concurrent traffic.
  const latest = (): AccountQuota | undefined => cache.get(key)?.quota;
  const publish = (quota: AccountQuota, expiresAt: number): AccountQuota => {
    // A lookup started later, or an invalidation, owns the cache entry.
    if (generations.get(key) === generation) {
      cache.set(key, { expiresAt, credential, quota });
      snapshots?.recordQuota(stored, quota, quotaSignature(quota.data));
    }
    return quota;
  };
  const baseMs = stored.provider === "claude" ? CLAUDE_CACHE_MS : CACHE_MS;
  if (
    stored.provider === "claude" &&
    claudeRateLimit.until > now &&
    canReadClaudeUsage(stored)
  ) {
    const paused = new AccountTrackingHttpError(
      "Claude subscription usage request failed (429)",
      429,
      null
    );
    return publish(
      toQuota({ provider: "claude" }, [paused], now, latest()),
      claudeRateLimit.until
    );
  }
  try {
    const account = await resolveAccount(database, stored);
    if (!account) {
      return null;
    }
    credential = credentialBinding(account);
    const result = await fetchAccountData(database, account, now, (current) => {
      credential = credentialBinding(current);
      const readings: LiveReading[] = [];
      if (generations.get(key) === generation) {
        liveDuringPoll.set(key, {
          credential,
          generation,
          startedAt: now,
          readings,
        });
      }
      return readings;
    });
    if (result.usageUnreadable) {
      const known = latest();
      return publish(
        known
          ? { ...known, error: null, errorStatus: null }
          : {
              fetchedAt: null,
              error: null,
              errorStatus: null,
              source: null,
              data: result.data,
            },
        now + PROFILE_CACHE_MS
      );
    }
    const previous = latest()?.data;
    if (result.data.provider === "claude") {
      // A read without the resets block was not evaluated for resets, so the
      // last known ones stay, with their own read time.
      if (
        previous?.provider === "claude" &&
        previous.resetCredits?.credential === credential
      ) {
        result.data.resetCredits ??= previous.resetCredits;
      }
    }
    let expiresAt = now + Math.max(baseMs, cacheDuration(result.errors));
    if (account.provider === "claude") {
      noteClaudeUsageResult(result.errors);
      if (claudeRateLimit.until > now) expiresAt = claudeRateLimit.until;
    }
    let quota = toQuota(result.data, result.errors, now, latest());
    for (const { limits, observedAt } of result.live ?? []) {
      const selected = selectLiveLimitsForPoll(
        quota.data,
        limits,
        Math.max(Date.now(), quota.fetchedAt ?? now, observedAt)
      );
      if (!selected) continue;
      quota = {
        ...quota,
        data: mergeLiveLimits(quota.data, selected, observedAt),
        fetchedAt: observedAt,
        source: "traffic",
      };
    }
    return publish(quota, expiresAt);
  } catch (error) {
    return publish(
      toQuota({ provider: stored.provider }, [error], now, latest()),
      now + Math.max(baseMs, cacheDuration([error]))
    );
  }
};

const loadProviderAccountQuota = (
  database: Database,
  stored: TrackingAccount,
  force: boolean
): Promise<AccountQuota | null> => {
  const key = quotaKey(stored);
  const pending = inFlight.get(key);
  if (pending && !force) {
    return pending;
  }
  const lookup = lookups.get(key) ?? { last: 0, running: 0 };
  lookup.last = ++lookupCount;
  lookup.running++;
  lookups.set(key, lookup);
  const request = fetchProviderAccountQuota(
    database,
    stored,
    key,
    nextGeneration(key)
  ).finally(() => {
    lookup.running--;
    if (inFlight.get(key) === request) {
      inFlight.delete(key);
      liveDuringPoll.delete(key);
    }
  });
  inFlight.set(key, request);
  return request;
};

// Live quota lookups take seconds, so an expired snapshot is returned at once
// and refreshed in the background. The UI shows when each snapshot was synced.
const getProviderAccountQuota = (
  database: Database,
  stored: TrackingAccount,
  force = false
): Promise<AccountQuota | null> => {
  const cached = cache.get(quotaKey(stored));
  if (force || !cached) {
    return loadProviderAccountQuota(database, stored, force);
  }
  if (quotaRefreshDue(stored, cached)) {
    loadProviderAccountQuota(database, stored, false).catch(() => undefined);
  }
  return Promise.resolve(cached.quota);
};

const quotaRefreshDue = (
  account: TrackingAccount,
  entry: QuotaEntry
): boolean =>
  entry.expiresAt <= Date.now() ||
  (account.provider === "claude" &&
    entry.credential !== credentialBinding(account));

const toResetTimestamp = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 10_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const quotaSignature = (data: TrackingData): QuotaSignature => {
  if (data.provider === "claude") {
    const subscription = data.subscription;
    const windows = [
      subscription?.fiveHour,
      subscription?.sevenDay,
      ...Object.values(subscription?.modelWindows ?? {}),
    ];
    return {
      plan: data.plan?.type ?? null,
      resets: windows
        .map((window) => toResetTimestamp(window?.resetsAt))
        .filter((value) => value !== null),
    };
  }
  const status = data.status;
  const windows = [
    status?.primaryWindow,
    status?.secondaryWindow,
    ...(status?.additionalRateLimits ?? []).flatMap((limit) => [
      limit.primaryWindow,
      limit.secondaryWindow,
    ]),
  ];
  return {
    plan: status?.planType ?? null,
    resets: windows
      .map((window) => toResetTimestamp(window?.resetAt))
      .filter((value) => value !== null),
  };
};

const parseJson = (value: string | null): unknown => {
  if (!value) {
    return null;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
};

const restoreSnapshot = (
  account: TrackingAccount,
  row: ProviderAccountSnapshotRow
): void => {
  const key = quotaKey(account);
  const profile = parseJson(row.profileJson) as AccountProfile | null;
  const restoredProfile =
    profile?.provider === account.provider ? profile : null;
  if (restoredProfile && !profiles.has(key)) {
    profiles.set(key, {
      profile: restoredProfile,
      fetchedAt: row.profileFetchedAt,
      error: null,
      expiresAt: row.profileFetchedAt ? profileExpiry(row.profileFetchedAt) : 0,
      organizationKey: profileOrganizationKey(restoredProfile),
      lookupCredential: credentialBinding(account),
    });
  }

  const data = parseJson(row.quotaJson) as TrackingData | null;
  if (data?.provider !== account.provider) {
    snapshots?.seed(account.id, row.updatedAt, null);
    return;
  }
  if (data.provider === "claude" && restoredProfile?.provider === "claude") {
    data.plan = restoredProfile.plan;
  }
  const baseMs = account.provider === "claude" ? CLAUDE_CACHE_MS : CACHE_MS;
  if (!cache.has(key)) {
    cache.set(key, {
      // Restored limits count as fresh only for what is left of the usual
      // interval since they (or Claude's resets) were fetched, so normal
      // refreshes continue.
      expiresAt:
        ((data.provider === "claude" ? data.resetCredits?.observedAt : null) ??
          row.quotaFetchedAt ??
          0) + baseMs,
      credential:
        data.provider === "claude" && data.resetCredits
          ? data.resetCredits.credential
          : credentialBinding(account),
      quota: {
        fetchedAt: row.quotaFetchedAt,
        error: row.lastError,
        errorStatus: row.lastErrorStatus,
        source: null,
        data,
      },
    });
  }
  snapshots?.seed(account.id, row.updatedAt, quotaSignature(data));
};

// Loads the last stored profiles and limits, so a fresh process shows them at
// once and only asks providers for what is out of date. Returns the accounts
// so warming does not read them again.
export const setAccountSnapshotStore = (
  store: AccountSnapshotStore | null
): void => {
  snapshots = store;
};

export const restoreProviderAccountSnapshots = (
  database: Database,
  store: AccountSnapshotStore
): Promise<ProviderAccountRecord[] | null> => {
  setAccountSnapshotStore(store);
  const restored = (async () => {
    try {
      const result = await listProviderAccountsWithSnapshots(database);
      const accounts = new Map(
        result.accounts
          .filter(isTrackingAccount)
          .map((account) => [account.id, account])
      );
      for (const row of result.snapshots) {
        const account = accounts.get(row.providerAccountId);
        if (account && row.accountIdentity === (account.accountId ?? "")) {
          restoreSnapshot(account, row);
        }
      }
      return result.accounts;
    } catch (error) {
      logWarn("account_snapshot_restore_failed", errorLogFields(error));
      return null;
    }
  })();
  snapshotsRestored = restored.then(() => undefined);
  return restored;
};

export const providerAccountSnapshotsRestored = (): Promise<void> =>
  snapshotsRestored;

// After a reauthorization or an admin refresh, the next sync looks the
// profile up again and does not wait out the usual interval for limits.
export const expireProviderAccountTracking = (
  providerAccountId: string
): void => {
  const prefix = `${providerAccountId}:`;
  for (const [key, entry] of profiles) {
    if (key.startsWith(prefix)) {
      entry.expiresAt = 0;
      entry.lookupCredential = null;
    }
  }
  for (const [key, entry] of cache) {
    if (key.startsWith(prefix)) {
      entry.expiresAt = 0;
      dropCachedResetCredits(key);
      inFlight.delete(key);
      nextGeneration(key);
    }
  }
};

export const peekProviderAccountProfiles = (
  providerAccounts: readonly ProviderAccountRecord[]
): Map<
  string,
  {
    fetchedAt: number | null;
    error: string | null;
    data: AccountProfile;
  } | null
> =>
  new Map(
    providerAccounts.filter(isTrackingAccount).map((account) => {
      const entry = profiles.get(quotaKey(account));
      return [
        account.id,
        entry?.profile
          ? {
              fetchedAt: entry.fetchedAt,
              error: entry.error,
              data: entry.profile,
            }
          : null,
      ];
    })
  );

export const getCachedProviderAccountQuota = (
  account: ProviderAccountRecord
): AccountQuota | null => cache.get(quotaKey(account))?.quota ?? null;

// Returns whatever snapshot is cached, without waiting on providers, and
// starts a lookup for accounts that have none or whose snapshot is stale.
export const peekProviderAccountQuotas = (
  database: Database,
  providerAccounts: readonly ProviderAccountRecord[]
): Map<string, AccountQuota | null> => {
  const quotas = new Map<string, AccountQuota | null>();
  for (const account of providerAccounts.filter(isTrackingAccount)) {
    const cached = cache.get(quotaKey(account));
    if (!cached || quotaRefreshDue(account, cached)) {
      loadProviderAccountQuota(database, account, false).catch(() => undefined);
    }
    quotas.set(account.id, cached?.quota ?? null);
  }
  return quotas;
};

const mergeLiveLimits = (
  previous: TrackingData | undefined,
  limits: LiveLimits,
  now: number
): TrackingData => {
  if (limits.provider === "claude") {
    const base = previous?.provider === "claude" ? previous : undefined;
    return {
      ...base,
      provider: "claude",
      subscription: mergeClaudeLiveLimits(base?.subscription, limits, now),
    };
  }
  const base = previous?.provider === "codex" ? previous : undefined;
  return {
    ...base,
    provider: "codex",
    status: mergeCodexLiveLimits(base?.status, limits, now),
  };
};

// Limits read from a proxied response refresh the shown limits. For Codex
// they count as a fresh sync; Claude polls stay due, since they also discover
// saved resets. This hot path only updates memory and buffered snapshots.
export const recordProviderAccountLiveLimits = (
  account: ProviderAccountRecord,
  limits: LiveLimits | null
): void => {
  if (
    !(limits && isTrackingAccount(account)) ||
    account.provider !== limits.provider
  ) {
    return;
  }
  try {
    const key = quotaKey(account);
    const now = Date.now();
    const cached = cache.get(key);
    const credential = credentialBinding(account);
    const entry = cached?.credential === credential ? cached : undefined;
    const quota: AccountQuota = {
      fetchedAt: now,
      error: null,
      errorStatus: null,
      source: "traffic",
      data: mergeLiveLimits(entry?.quota.data, limits, now),
    };
    cache.set(key, {
      quota,
      credential,
      // Without an earlier poll the plan and the limits only the usage
      // endpoints report are missing, so the next read still polls.
      expiresAt:
        entry && account.provider === "codex"
          ? Math.max(entry.expiresAt, now + CACHE_MS)
          : (entry?.expiresAt ?? now),
    });
    const poll = liveDuringPoll.get(key);
    if (
      poll?.credential === credential &&
      poll.generation === generations.get(key)
    ) {
      // The poll persists the reconciled limits. A provisional reading can
      // have a later timestamp and block that result even when it loses.
      poll.readings.push({ limits, observedAt: now });
      return;
    }
    snapshots?.recordQuota(account, quota, quotaSignature(quota.data));
  } catch (error) {
    logWarn("provider_account_live_limits_failed", {
      provider: account.provider,
      providerAccountId: account.id,
      ...errorLogFields(error),
    });
  }
};

// A fresh process (every deploy) starts with no snapshots; loading them right
// away means the first admin visit does not wait on providers.
export const warmProviderAccountQuotas = async (
  database: Database,
  accounts?: readonly ProviderAccountRecord[] | null
): Promise<void> => {
  peekProviderAccountQuotas(
    database,
    accounts ?? (await listProviderAccounts(database))
  );
};

export const listProviderAccountQuotas = async (
  database: Database,
  providerAccounts: readonly ProviderAccountRecord[]
) => {
  const accounts = providerAccounts.filter(isTrackingAccount);
  const quotas = await Promise.all(
    accounts.map((account) => getProviderAccountQuota(database, account))
  );
  return new Map(
    accounts.map((account, index) => [account.id, quotas[index] ?? null])
  );
};

export const queryCodexThreadUsage = async (
  database: Database,
  providerAccountId: string,
  threadIds: readonly string[]
) => {
  const stored = await findProviderAccountById(database, providerAccountId);
  if (!stored || !isTrackingAccount(stored) || stored.provider !== "codex") {
    return null;
  }
  const account = await resolveAccount(database, stored);
  if (!account) {
    return null;
  }
  return retryAfter401(database, account, (current) =>
    fetchCodexThreadUsage(current.accessToken, current.accountId, threadIds)
  );
};

// Proxied traffic keeps postponing Codex polls, so a spend reloads the limits
// and credits at once; the read starts after the spend settled.
export const reloadCodexQuota = async (
  database: Database,
  account: TrackingAccount
): Promise<void> => {
  await loadProviderAccountQuota(database, account, true);
};

export const peekCodexResetCredits = (
  account: TrackingAccount
): CodexTrackingData["resetCredits"] | null => {
  const data = cache.get(quotaKey(account))?.quota.data;
  return data?.provider === "codex" ? (data.resetCredits ?? null) : null;
};

export const peekClaudeResetCredits = (
  account: TrackingAccount
): ClaudeResetCredits | null => {
  const data = cache.get(quotaKey(account))?.quota.data;
  const credits = data?.provider === "claude" ? data.resetCredits : null;
  return credits?.credential === credentialBinding(account) ? credits : null;
};

type ResetLimit = {
  percent: number;
  resetsAt: number | null;
  // When Claude last reported the percent; other limits may be newer.
  observedAt?: number | undefined;
};

// A window whose reset time has passed counts as unused.
const toResetLimit = (
  percent: number | null | undefined,
  resetsAt: number | null,
  now: number
): ResetLimit | null => {
  const used = resetsAt !== null && resetsAt <= now ? 0 : percent;
  return typeof used === "number" && Number.isFinite(used) && used >= 0
    ? { percent: Math.min(100, used), resetsAt }
    : null;
};

// Each Claude limit a reset could refill, from the latest polled and live
// limits.
const claudeResetLimits = (
  account: TrackingAccount,
  credits: ClaudeResetCredits,
  now: number
): Map<ClaudeResetLimitType, ResetLimit> => {
  const entry = cache.get(quotaKey(account));
  const data =
    entry &&
    [credentialBinding(account), credits.credential].includes(entry.credential)
      ? entry.quota.data
      : null;
  const usage = data?.provider === "claude" ? data.subscription : null;
  const windows: Record<
    string,
    ClaudeSubscriptionUsage["fiveHour"] | undefined
  > = {
    ...usage?.modelWindows,
    five_hour: usage?.fiveHour,
    seven_day: usage?.sevenDay,
  };
  const limits = new Map<ClaudeResetLimitType, ResetLimit>();
  for (const type of claudeResetLimitTypes) {
    const window = windows[type];
    const limit = toResetLimit(
      window?.utilization,
      toResetTimestamp(window?.resetsAt),
      now
    );
    if (limit) limits.set(type, { ...limit, observedAt: window?.observedAt });
  }
  return limits;
};

export const claudeResetLimitUsage = (
  account: TrackingAccount,
  credits: ClaudeResetCredits,
  now: number
): ClaudeResetLimitUsage =>
  Object.fromEntries(
    [...claudeResetLimits(account, credits, now)].map(([type, limit]) => [
      type,
      limit.percent,
    ])
  );

// The account-wide limits a reset clears. Limits on a single model are left
// out: the account still works while one is full.
export const limitsClearedBy = (
  account: TrackingAccount,
  clears: readonly string[],
  now: number
): ResetLimit[] => {
  if (account.provider === "claude") {
    const credits = peekClaudeResetCredits(account);
    if (!credits) return [];
    const limits = claudeResetLimits(account, credits, now);
    return (["five_hour", "seven_day"] as const)
      .filter((type) => clears.includes(type))
      .map((type) => limits.get(type))
      .filter((limit) => limit !== undefined);
  }
  const data = cache.get(quotaKey(account))?.quota.data;
  const status = data?.provider === "codex" ? data.status : null;
  return Object.entries({
    primary: status?.primaryWindow,
    secondary: status?.secondaryWindow,
  })
    .filter(([name]) => clears.includes(name))
    .map(([, window]) =>
      toResetLimit(window?.usedPercent, toResetTimestamp(window?.resetAt), now)
    )
    .filter((limit) => limit !== null);
};

// A spend invalidates reset credits and earlier reads without moving the next
// scheduled poll or the shared Claude rate-limit pause.
export const invalidateResetCredits = (account: TrackingAccount): void => {
  const key = quotaKey(account);
  dropCachedResetCredits(key);
  const entry = cache.get(key);
  const poll = liveDuringPoll.get(key);
  if (entry && poll) {
    entry.expiresAt = Math.max(
      entry.expiresAt,
      poll.startedAt +
        (account.provider === "claude" ? CLAUDE_CACHE_MS : CACHE_MS)
    );
  }
  inFlight.delete(key);
  liveDuringPoll.delete(key);
  nextGeneration(key);
  const quota = cache.get(key)?.quota;
  if (quota) snapshots?.recordQuota(account, quota, quotaSignature(quota.data));
};

// One read a few seconds after a reset, once the upstream reports its effect.
// Skipped when another lookup started since or is still running; the lookup
// itself waits out the shared Claude 429 pause.
export const scheduleConfirmingRead = (
  database: Database,
  account: TrackingAccount
): void => {
  const key = quotaKey(account);
  const after = lookups.get(key)?.last ?? 0;
  setTimeout(() => {
    const lookup = lookups.get(key);
    if (lookup && (lookup.running || lookup.last > after)) return;
    loadProviderAccountQuota(database, account, false).catch(() => undefined);
  }, CONFIRMING_READ_DELAY_MS).unref();
};
