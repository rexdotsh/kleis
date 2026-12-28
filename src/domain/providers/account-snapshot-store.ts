import type { Database } from "../../db";
import {
  type CapacitySample,
  RETENTION_MS,
  sampleBucket,
  writeCapacitySamples,
} from "../../db/repositories/capacity";
import {
  type ProviderAccountSnapshotWrite,
  upsertProviderAccountSnapshots,
} from "../../db/repositories/provider-account-snapshots";
import { isConstraintError } from "../../db/repositories/provider-accounts";
import { errorLogFields, logError } from "../../utils/log";
import { weeklyWindows } from "./account-limits";
import type { AccountQuota } from "./provider-account-tracking";

const MIN_WRITE_INTERVAL_MS = 5 * 60_000;
const FLUSH_TICK_MS = 30_000;

// What decides whether a new quota is worth writing at once: the plan, and the
// times the limit windows reset.
export type QuotaSignature = { plan: string | null; resets: number[] };

type SnapshotAccount = { id: string; accountId: string | null };

type Pending = ProviderAccountSnapshotWrite & {
  dueAt: number;
  data?: AccountQuota["data"];
};

const isImmediateChange = (
  previous: QuotaSignature | undefined,
  next: QuotaSignature,
  now: number
): boolean => {
  if (!previous) {
    return false;
  }
  if (previous.plan !== next.plan) {
    return true;
  }
  return previous.resets.some(
    (resetAt) => resetAt <= now && !next.resets.includes(resetAt)
  );
};

const mergePending = (older: Pending, newer: Pending): Pending => {
  const sameIdentity = older.accountIdentity === newer.accountIdentity;
  const merged: Pending = {
    ...newer,
    dueAt: Math.min(older.dueAt, newer.dueAt),
  };
  if (sameIdentity && !newer.profile && older.profile) {
    merged.profile = older.profile;
  }
  if (sameIdentity && !newer.quota && older.quota) {
    merged.quota = older.quota;
    if (older.data) merged.data = older.data;
  }
  return merged;
};

// Quota lookups run every minute or few; their snapshots are written at most
// every five minutes per account, unless the plan changed or a limit window
// reset. Profiles change rarely and are written at once.
export const createAccountSnapshotStore = (database: Database) => {
  const pending = new Map<string, Pending>();
  const lastWrittenAt = new Map<string, number>();
  const signatures = new Map<string, QuotaSignature>();
  const sampled = new Map<string, number>();
  let nextPrune = 0;
  let flushing: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  // A failed row is due again only later, so flushes that were waiting for the
  // failed one don't each retry it.
  const requeue = (row: Pending): void => {
    const retry = { ...row, dueAt: Date.now() + FLUSH_TICK_MS };
    const newer = pending.get(row.providerAccountId);
    pending.set(
      row.providerAccountId,
      newer ? mergePending(retry, newer) : retry
    );
    ensureTimer();
  };

  const write = async (rows: Pending[], now: number): Promise<void> => {
    try {
      await upsertProviderAccountSnapshots(database, rows);
    } catch (error) {
      const [row] = rows;
      if (row && rows.length === 1) {
        // A constraint rejects the row itself, such as for a deleted account.
        const willRetry = !isConstraintError(error);
        if (willRetry) {
          requeue(row);
        }
        logError("account_snapshot_write_failed", {
          providerAccountId: row.providerAccountId,
          willRetry,
          ...errorLogFields(error),
        });
        return;
      }
      // One deleted account must not drop everyone else's snapshot.
      for (const row of rows) await write([row], now);
      return;
    }
    try {
      await sample(rows, now);
    } catch (error) {
      logError("capacity_sample_failed", errorLogFields(error));
    }
  };

  const sample = async (rows: Pending[], now: number) => {
    const samples: CapacitySample[] = [];
    for (const { providerAccountId, accountIdentity, quota, data } of rows) {
      const observedAt = quota?.fetchedAt;
      if (!observedAt || !data || observedAt < now - RETENTION_MS) continue;
      const bucketStart = sampleBucket(observedAt);
      if (
        sampled.get(`${providerAccountId}:${accountIdentity}`) === bucketStart
      )
        continue;
      const windows = weeklyWindows(data, observedAt);
      if (windows.length)
        samples.push({
          providerAccountId,
          accountIdentity,
          observedAt,
          bucketStart,
          windows,
        });
    }
    const prune = now >= nextPrune;
    await writeCapacitySamples(database, samples, prune ? now : null);
    if (prune) nextPrune = now + 3_600_000;
    for (const row of samples)
      sampled.set(
        `${row.providerAccountId}:${row.accountIdentity}`,
        row.bucketStart
      );
  };

  const flush = async (input: { onlyDue?: boolean } = {}): Promise<void> => {
    while (flushing) {
      await flushing;
    }
    const now = Date.now();
    const rows = Array.from(pending.values()).filter(
      (row) => !input.onlyDue || row.dueAt <= now
    );
    if (!rows.length) {
      return;
    }
    for (const row of rows) {
      pending.delete(row.providerAccountId);
      lastWrittenAt.set(row.providerAccountId, now);
    }
    flushing = write(rows, now).finally(() => {
      flushing = null;
    });
    await flushing;
  };

  const ensureTimer = (): void => {
    if (timer) {
      return;
    }
    timer = setInterval(() => {
      if (flushing) {
        return;
      }
      flush({ onlyDue: true }).catch(() => undefined);
    }, FLUSH_TICK_MS);
    timer.unref?.();
  };

  const enqueue = (row: Pending): void => {
    const existing = pending.get(row.providerAccountId);
    pending.set(
      row.providerAccountId,
      existing ? mergePending(existing, row) : row
    );
    if (row.dueAt <= Date.now()) {
      flush({ onlyDue: true }).catch(() => undefined);
    } else {
      ensureTimer();
    }
  };

  return {
    // Accounts restored from the database start their write interval from the
    // stored snapshot, not from zero.
    seed(
      providerAccountId: string,
      writtenAt: number,
      signature: QuotaSignature | null
    ): void {
      lastWrittenAt.set(providerAccountId, writtenAt);
      if (signature) {
        signatures.set(providerAccountId, signature);
      }
    },
    recordQuota(
      account: SnapshotAccount,
      quota: Omit<AccountQuota, "source">,
      signature: QuotaSignature
    ): void {
      const now = Date.now();
      const immediate = isImmediateChange(
        signatures.get(account.id),
        signature,
        now
      );
      signatures.set(account.id, signature);
      const writtenAt = lastWrittenAt.get(account.id);
      enqueue({
        providerAccountId: account.id,
        accountIdentity: account.accountId ?? "",
        data: quota.data,
        quota: {
          json: JSON.stringify(quota.data),
          fetchedAt: quota.fetchedAt,
          error: quota.error,
          errorStatus: quota.errorStatus,
        },
        updatedAt: now,
        dueAt:
          immediate || writtenAt === undefined
            ? now
            : writtenAt + MIN_WRITE_INTERVAL_MS,
      });
    },
    recordProfile(
      account: SnapshotAccount,
      profile: unknown,
      fetchedAt: number | null
    ): void {
      const now = Date.now();
      enqueue({
        providerAccountId: account.id,
        accountIdentity: account.accountId ?? "",
        profile: { json: JSON.stringify(profile), fetchedAt },
        updatedAt: now,
        dueAt: now,
      });
    },
    flush: (): Promise<void> => flush(),
    settled: async (): Promise<void> => {
      while (flushing) {
        await flushing;
      }
    },
  };
};

export type AccountSnapshotStore = ReturnType<
  typeof createAccountSnapshotStore
>;
