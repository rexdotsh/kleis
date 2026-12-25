import { and, eq, gt, isNull, lt, ne, notExists, or, sql } from "drizzle-orm";

import type { Database } from "../index";
import { type Provider, providerAccounts, resetSpends } from "../schema";
import {
  type ProviderAccountRecord,
  toProviderAccountRecord,
} from "./provider-accounts";

// A pending spend older than this stops blocking its account.
const PENDING_EXPIRES_MS = 3 * 60_000;

// Any spend on the account within this time, by hand or by any process, holds
// back an automatic one.
const AUTOMATIC_SPACING_MS = 60 * 60_000;

// The literal condition lets SQLite use the index that holds only the accounts
// that opted in.
const allowsAutomaticSpends = and(
  sql`${providerAccounts.autoUseResets} = 1`,
  eq(providerAccounts.enabled, true),
  or(
    isNull(providerAccounts.lastRefreshStatus),
    ne(providerAccounts.lastRefreshStatus, "reauthorize")
  )
);

// The accounts an automatic spend may be recorded for now. Read every minute.
export const listAutoResetAccounts = async (
  database: Database,
  now = Date.now()
): Promise<ProviderAccountRecord[]> =>
  (
    await database
      .select()
      .from(providerAccounts)
      .where(
        and(
          allowsAutomaticSpends,
          notExists(
            database
              .select({ requestId: resetSpends.requestId })
              .from(resetSpends)
              .where(
                and(
                  eq(resetSpends.providerAccountId, providerAccounts.id),
                  gt(resetSpends.updatedAt, now - AUTOMATIC_SPACING_MS)
                )
              )
          )
        )
      )
  ).map(toProviderAccountRecord);

// Records a pending spend with a new request ID. Refused while the account
// has a pending spend, or one that settled or expired after `observedAt`, the
// time the discovery data the spend was checked against was read. Settle
// times are taken after the upstream answered, so a read started at that
// time already shows the outcome. An automatic spend also needs the account to
// still allow it, and an hour without any other.
export const startResetSpend = async (
  database: Database,
  spend: {
    provider: Provider;
    providerAccountId: string;
    itemId: string;
    automatic?: boolean;
  },
  observedAt: number,
  now = Date.now()
): Promise<{ requestId: string } | { blocked: "in_progress" | "stale" }> => {
  const requestId = crypto.randomUUID();
  const account = spend.providerAccountId;
  const spentSince = spend.automatic
    ? Math.min(observedAt, now - AUTOMATIC_SPACING_MS)
    : observedAt;
  const allowed = spend.automatic
    ? sql`and exists (select 1 from ${providerAccounts}
        where ${providerAccounts.id} = ${account} and ${allowsAutomaticSpends})`
    : sql``;
  const [, inserted, pending] = await database.batch([
    database
      .update(resetSpends)
      .set({ status: "expired", updatedAt: now })
      .where(
        and(
          eq(resetSpends.providerAccountId, account),
          eq(resetSpends.status, "pending"),
          lt(resetSpends.createdAt, now - PENDING_EXPIRES_MS)
        )
      ),
    database.run(sql`
      insert into reset_spends (request_id, provider, provider_account_id,
        item_id, status, created_at, updated_at)
      select ${requestId}, ${spend.provider}, ${account}, ${spend.itemId},
        'pending', ${now}, ${now}
      where not exists (
        select 1 from reset_spends where provider_account_id = ${account}
          and (status = 'pending' or updated_at > ${spentSince})
      ) ${allowed}`),
    database
      .select({ requestId: resetSpends.requestId })
      .from(resetSpends)
      .where(
        and(
          eq(resetSpends.providerAccountId, account),
          eq(resetSpends.status, "pending")
        )
      ),
  ]);
  if (inserted.rowsAffected) return { requestId };
  return { blocked: pending.length ? "in_progress" : "stale" };
};

export const settleResetSpend = async (
  database: Database,
  requestId: string,
  status: "completed" | "failed"
): Promise<void> => {
  await database
    .update(resetSpends)
    .set({ status, updatedAt: Date.now() })
    .where(
      and(
        eq(resetSpends.requestId, requestId),
        eq(resetSpends.status, "pending")
      )
    );
};
