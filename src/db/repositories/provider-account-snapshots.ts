import { type SQL, sql } from "drizzle-orm";

import type { Database } from "../index";
import { providerAccounts, providerAccountSnapshots } from "../schema";
import {
  type ProviderAccountRecord,
  toProviderAccountRecord,
} from "./provider-accounts";

export type ProviderAccountSnapshotRow =
  typeof providerAccountSnapshots.$inferSelect;

export type ProviderAccountSnapshotWrite = {
  providerAccountId: string;
  accountIdentity: string;
  profile?: { json: string; fetchedAt: number | null };
  quota?: {
    json: string;
    fetchedAt: number | null;
    error: string | null;
    errorStatus: number | null;
  };
  updatedAt: number;
};

const identityChanged = sql`account_identity <> excluded.account_identity`;

// Failed checks retain the last successful fetch time. Break ties by write
// time so a delayed flush cannot undo a later error or recovery.
const freshSection = (section: "profile" | "quota") => {
  const at = sql.identifier(`${section}_fetched_at`);
  const json = sql.identifier(`${section}_json`);
  return sql`(${json} is null
    or excluded.${at} > ${at}
    or (${at} is null and excluded.${at} is not null)
    or (excluded.${at} is ${at} and excluded.updated_at >= updated_at))`;
};

// On an identity change, even omitted sections must be replaced with null.
const mergeColumn = (fresh: SQL, key: keyof ProviderAccountSnapshotRow) => {
  const name = sql.identifier(providerAccountSnapshots[key].name);
  return sql`case when ${identityChanged} or ${fresh} then excluded.${name} else ${name} end`;
};

const upsertStatement = (
  database: Database,
  write: ProviderAccountSnapshotWrite
) => {
  const values = {
    providerAccountId: write.providerAccountId,
    accountIdentity: write.accountIdentity,
    profileJson: write.profile?.json ?? null,
    profileFetchedAt: write.profile?.fetchedAt ?? null,
    quotaJson: write.quota?.json ?? null,
    quotaFetchedAt: write.quota?.fetchedAt ?? null,
    lastError: write.quota?.error ?? null,
    lastErrorStatus: write.quota?.errorStatus ?? null,
    updatedAt: write.updatedAt,
  };
  const profile = write.profile ? freshSection("profile") : sql`false`;
  const quota = write.quota ? freshSection("quota") : sql`false`;
  return database
    .insert(providerAccountSnapshots)
    .values(values)
    .onConflictDoUpdate({
      target: providerAccountSnapshots.providerAccountId,
      setWhere: sql`case when ${identityChanged} then excluded.updated_at >= updated_at
        else ${profile} or ${quota} end`,
      set: {
        profileJson: mergeColumn(profile, "profileJson"),
        profileFetchedAt: mergeColumn(profile, "profileFetchedAt"),
        quotaJson: mergeColumn(quota, "quotaJson"),
        quotaFetchedAt: mergeColumn(quota, "quotaFetchedAt"),
        lastError: mergeColumn(quota, "lastError"),
        lastErrorStatus: mergeColumn(quota, "lastErrorStatus"),
        accountIdentity: sql`excluded.account_identity`,
        updatedAt: sql`max(updated_at, excluded.updated_at)`,
      },
    });
};

// Snapshot writes deliberately skip the lookup-cache invalidation that every
// provider_accounts write does: they never change how requests are routed.
export const upsertProviderAccountSnapshots = async (
  database: Database,
  writes: readonly ProviderAccountSnapshotWrite[]
): Promise<void> => {
  const [first, ...rest] = writes.map((write) =>
    upsertStatement(database, write)
  );
  if (!first) {
    return;
  }
  await database.batch([first, ...rest]);
};

export const listProviderAccountsWithSnapshots = async (
  database: Database
): Promise<{
  accounts: ProviderAccountRecord[];
  snapshots: ProviderAccountSnapshotRow[];
}> => {
  const [accountRows, snapshots] = await database.batch([
    database.select().from(providerAccounts),
    database.select().from(providerAccountSnapshots),
  ]);
  return { accounts: accountRows.map(toProviderAccountRecord), snapshots };
};
