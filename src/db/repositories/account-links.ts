import {
  and,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";

import type { Database } from "../index";
import {
  accountLinks,
  oauthStates,
  providerAccounts,
  type Provider,
} from "../schema";
import type { OAuthStateRecord } from "./oauth-states";
import {
  selectProviderAccounts,
  toProviderAccountRecord,
  type ProviderAccountRecord,
} from "./provider-accounts";

// A reauthorize link renews an account; a connect link adds a new one.
export type AccountLinkPurpose = "reauth" | "connect";

export type AccountLinkRecord = typeof accountLinks.$inferSelect;

export type ReauthLinkSummary = Pick<
  AccountLinkRecord,
  "expiresAt" | "createdAt"
>;

export type ConnectLinkSummary = ReauthLinkSummary & {
  id: string;
  provider: Provider;
  label: string;
};

const hashLinkToken = (token: string): string =>
  new Bun.CryptoHasher("sha256").update(token).digest("hex");

const isOpen = (now: number) =>
  and(
    isNull(accountLinks.usedAt),
    isNull(accountLinks.revokedAt),
    gt(accountLinks.expiresAt, now)
  );

// Creating a link revokes every earlier link of the account, used or not, in
// the same transaction.
export const createReauthLink = async (
  database: Database,
  input: { providerAccountId: string; token: string; expiresAt: number },
  now: number
): Promise<ReauthLinkSummary> => {
  await database.batch([
    database
      .update(accountLinks)
      .set({ revokedAt: now })
      .where(
        and(
          eq(accountLinks.providerAccountId, input.providerAccountId),
          isNull(accountLinks.revokedAt)
        )
      ),
    database.insert(accountLinks).values({
      id: crypto.randomUUID(),
      providerAccountId: input.providerAccountId,
      tokenHash: hashLinkToken(input.token),
      expiresAt: input.expiresAt,
      createdAt: now,
    }),
  ]);
  return { expiresAt: input.expiresAt, createdAt: now };
};

export const createConnectLink = async (
  database: Database,
  input: {
    provider: Provider;
    label: string;
    token: string;
    expiresAt: number;
  },
  now: number
): Promise<ConnectLinkSummary> => {
  const { token, ...link } = input;
  const summary = { ...link, id: crypto.randomUUID(), createdAt: now };
  await database
    .insert(accountLinks)
    .values({ ...summary, tokenHash: hashLinkToken(token) });
  return summary;
};

export const revokeReauthLink = async (
  database: Database,
  providerAccountId: string,
  now: number
): Promise<boolean> => {
  const result = await database
    .update(accountLinks)
    .set({ revokedAt: now })
    .where(
      and(eq(accountLinks.providerAccountId, providerAccountId), isOpen(now))
    );
  return result.rowsAffected > 0;
};

export const revokeConnectLink = async (
  database: Database,
  linkId: string,
  now: number
): Promise<boolean> => {
  const result = await database
    .update(accountLinks)
    .set({ revokedAt: now })
    .where(
      and(
        eq(accountLinks.id, linkId),
        isNull(accountLinks.providerAccountId),
        isOpen(now)
      )
    );
  return result.rowsAffected > 0;
};

// A link that hasn't expired or been revoked, with the sign-in it started if
// that can still finish. The token is looked up by its hash, so no comparison
// runs on the token.
export const findAccountLink = async (
  database: Database,
  purpose: AccountLinkPurpose,
  token: string,
  now: number
): Promise<{
  link: AccountLinkRecord;
  account: ProviderAccountRecord | null;
  signIn: OAuthStateRecord | null;
} | null> => {
  const [row] = await database
    .select({
      link: accountLinks,
      account: providerAccounts,
      signIn: oauthStates,
    })
    .from(accountLinks)
    .leftJoin(
      providerAccounts,
      eq(providerAccounts.id, accountLinks.providerAccountId)
    )
    .leftJoin(
      oauthStates,
      and(
        eq(oauthStates.state, accountLinks.oauthState),
        gt(oauthStates.expiresAt, now)
      )
    )
    .where(
      and(
        eq(accountLinks.tokenHash, hashLinkToken(token)),
        purpose === "reauth"
          ? isNotNull(accountLinks.providerAccountId)
          : isNull(accountLinks.providerAccountId),
        isNull(accountLinks.revokedAt),
        gt(accountLinks.expiresAt, now)
      )
    )
    .limit(1);
  return row
    ? {
        ...row,
        account: row.account ? toProviderAccountRecord(row.account) : null,
      }
    : null;
};

// Swaps in a new sign-in flow only if the link still holds `previous`, so
// concurrent starts can't both replace the same flow.
export const swapAccountLinkOAuthState = async (
  database: Database,
  linkId: string,
  previous: string | null,
  state: string,
  now: number
): Promise<boolean> => {
  const result = await database
    .update(accountLinks)
    .set({ oauthState: state, lastError: null })
    .where(
      and(
        eq(accountLinks.id, linkId),
        isOpen(now),
        sql`${accountLinks.oauthState} is ${previous}`
      )
    );
  return result.rowsAffected > 0;
};

export const findOpenAccountLinkOAuthState = async (
  database: Database,
  linkId: string,
  now: number
): Promise<{ oauthState: string | null } | null> =>
  (await database
    .select({ oauthState: accountLinks.oauthState })
    .from(accountLinks)
    .where(and(eq(accountLinks.id, linkId), isOpen(now)))
    .get()) ?? null;

// Reserves the link's device sign-in for one caller until `until`, or extends
// the caller's own reservation, which ends at `heldUntil`. Fails when another
// caller has it, the link started another sign-in, or the link has closed.
export const holdAccountLink = async (
  database: Database,
  link: Pick<AccountLinkRecord, "id" | "oauthState">,
  heldUntil: number | null,
  until: number,
  now: number
): Promise<boolean> => {
  const result = await database
    .update(accountLinks)
    .set({ pollingUntil: until })
    .where(
      and(
        eq(accountLinks.id, link.id),
        isOpen(now),
        sql`${accountLinks.oauthState} is ${link.oauthState}`,
        heldUntil === null
          ? or(
              isNull(accountLinks.pollingUntil),
              lte(accountLinks.pollingUntil, now)
            )
          : eq(accountLinks.pollingUntil, heldUntil)
      )
    );
  return result.rowsAffected > 0;
};

export const releaseAccountLink = async (
  database: Database,
  linkId: string,
  heldUntil: number,
  changes: { oauthState?: string; lastError: string | null }
): Promise<boolean> => {
  const result = await database
    .update(accountLinks)
    .set({ ...changes, pollingUntil: null })
    .where(
      and(eq(accountLinks.id, linkId), eq(accountLinks.pollingUntil, heldUntil))
    );
  return result.rowsAffected > 0;
};

export const recordAccountLinkFailure = async (
  database: Database,
  linkId: string,
  message: string,
  maxFailedAttempts: number,
  now: number
): Promise<"open" | "attempt_limit" | "unavailable"> => {
  const [row] = await database
    .update(accountLinks)
    .set({
      failedAttempts: sql`${accountLinks.failedAttempts} + 1`,
      lastError: message,
      pollingUntil: null,
      revokedAt: sql`case when ${accountLinks.failedAttempts} + 1 >= ${maxFailedAttempts} then ${now} else ${accountLinks.revokedAt} end`,
    })
    .where(and(eq(accountLinks.id, linkId), isOpen(now)))
    .returning({ revokedAt: accountLinks.revokedAt });
  if (!row) return "unavailable";
  return row.revokedAt === null ? "open" : "attempt_limit";
};

export const listProviderAccountsWithLinks = async (
  database: Database,
  now: number
): Promise<{
  accounts: ProviderAccountRecord[];
  reauthLinks: Map<string, ReauthLinkSummary>;
  connectLinks: ConnectLinkSummary[];
}> => {
  const [accounts, links] = await database.batch([
    selectProviderAccounts(database),
    database
      .select({
        id: accountLinks.id,
        providerAccountId: accountLinks.providerAccountId,
        provider: accountLinks.provider,
        label: accountLinks.label,
        expiresAt: accountLinks.expiresAt,
        createdAt: accountLinks.createdAt,
      })
      .from(accountLinks)
      .where(isOpen(now))
      .orderBy(desc(accountLinks.createdAt)),
  ]);
  const accountReauthLinks = new Map<string, ReauthLinkSummary>();
  const connectLinks: ConnectLinkSummary[] = [];
  for (const { id, providerAccountId, provider, label, ...link } of links) {
    if (providerAccountId) {
      accountReauthLinks.set(providerAccountId, link);
    } else if (provider && label) {
      connectLinks.push({ id, provider, label, ...link });
    }
  }
  return {
    accounts: accounts.map(toProviderAccountRecord),
    reauthLinks: accountReauthLinks,
    connectLinks,
  };
};
