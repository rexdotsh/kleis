import type { Database } from "../db";
import {
  USAGE_BATCH_MAX_AGE_MS,
  type UsageBucketWrite,
  upsertUsageRows,
} from "../db/repositories/request-usage";
import { CACHE_REPAID_GROUP_COLUMNS } from "../db/repositories/usage-shared";
import { errorLogFields, logError, logWarn } from "../utils/log";

const FLUSH_INTERVAL_MS = 2000;
const FLUSH_AT_ROWS = 200;
const MAX_PENDING_ROWS = 20_000;

const SUMMED_FIELDS = [
  "requestCount",
  "successCount",
  "clientErrorCount",
  "serverErrorCount",
  "authErrorCount",
  "rateLimitCount",
  "proxyErrorCount",
  "upstreamErrorCount",
  "totalLatencyMs",
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "cacheRepaidTokens",
  ...CACHE_REPAID_GROUP_COLUMNS,
  "inputTotalTokens",
  "reasoningTokens",
  "totalTokens",
] as const;

const bucketKey = (row: UsageBucketWrite): string =>
  [
    row.bucketStart,
    row.apiKeyId,
    row.providerAccountId,
    row.provider,
    row.endpoint,
    row.model,
  ].join("\u0000");

const mergeInto = (target: UsageBucketWrite, row: UsageBucketWrite): void => {
  for (const field of SUMMED_FIELDS) {
    target[field] += row[field];
  }
  target.maxLatencyMs = Math.max(target.maxLatencyMs, row.maxLatencyMs);
  target.lastRequestAt = Math.max(target.lastRequestAt, row.lastRequestAt);
};

type UsageBatch = {
  sequence: number;
  rows: readonly UsageBucketWrite[];
  createdAt: number;
};

// Proxied requests add usage here instead of writing to Turso one request at a
// time; rows for the same minute bucket merge and are written in one batch.
export const createUsageBuffer = (
  database: Database,
  options: { flushIntervalMs?: number } = {}
) => {
  const writerId = crypto.randomUUID();
  let pending = new Map<string, UsageBucketWrite>();
  // The batch being written. A failed write may still have committed, so it is
  // sent again unchanged and new usage waits in pending.
  let inFlight: UsageBatch | null = null;
  let lastSequence = 0;
  let flushing: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const pendingRows = (): number => pending.size + (inFlight?.rows.length ?? 0);

  const nextBatch = (): UsageBatch | null => {
    if (!pending.size) {
      return null;
    }
    const rows = Array.from(pending.values());
    pending = new Map();
    lastSequence += 1;
    return { sequence: lastSequence, rows, createdAt: Date.now() };
  };

  const writeAll = async (): Promise<void> => {
    try {
      for (;;) {
        inFlight ??= nextBatch();
        if (!inFlight) {
          return;
        }
        const { sequence, rows, createdAt } = inFlight;
        if (Date.now() - createdAt > USAGE_BATCH_MAX_AGE_MS) {
          inFlight = null;
          logError("usage_flush_expired", { rows: rows.length });
          continue;
        }
        await upsertUsageRows(database, rows, { writerId, sequence });
        inFlight = null;
      }
    } catch (error) {
      const failed = { rows: inFlight?.rows.length, ...errorLogFields(error) };
      if (pendingRows() > MAX_PENDING_ROWS) {
        inFlight = null;
        logError("usage_flush_dropped", failed);
        return;
      }
      logWarn("usage_flush_failed", failed);
    }
  };

  // Resolves once everything added so far is written, or a write that started
  // after this call has failed.
  const flush = async (): Promise<void> => {
    await flushing;
    if (!flushing && pendingRows()) {
      // Cleared here, because writeAll can finish before it is assigned.
      flushing = writeAll().finally(() => {
        flushing = null;
      });
    }
    await flushing;
  };

  return {
    add(row: UsageBucketWrite): void {
      const key = bucketKey(row);
      const existing = pending.get(key);
      if (existing) {
        mergeInto(existing, row);
      } else {
        pending.set(key, { ...row });
      }
      if (!timer) {
        timer = setInterval(() => {
          flush().catch(() => undefined);
        }, options.flushIntervalMs ?? FLUSH_INTERVAL_MS);
        timer.unref?.();
      }
      // A batch that failed is retried by the timer, not by every request.
      if (pending.size >= FLUSH_AT_ROWS && !inFlight) {
        flush().catch(() => undefined);
      }
    },
    flush,
    pendingRows,
  };
};
