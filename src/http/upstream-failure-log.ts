import type { Provider } from "../db/schema";
import { logError, logInfo, logWarn, type LogFields } from "../utils/log";

const LOG_INTERVAL_MS = 60_000;
const LINES_PER_INTERVAL = 5;
const MAX_FAILURE_KEYS = 256;
const FLUSH_INTERVAL_MS = 1000;

type FailureEvent =
  | "proxy_upstream_response_failed"
  | "proxy_account_unavailable";

export type FailureFields = LogFields & {
  provider: Provider;
  status: number;
  errorType: string | null;
  errorCode: string | null;
};

type FailureEntry = {
  event: FailureEvent;
  level: "info" | "warn" | "error";
  fields: Pick<
    FailureFields,
    "provider" | "status" | "errorType" | "errorCode"
  >;
  windowStart: number;
  logged: number;
  suppressedCount: number;
};

type SummaryReason = "window_expired" | "evicted" | "shutdown";

const writers = { info: logInfo, warn: logWarn, error: logError } as const;

// Logs up to LINES_PER_INTERVAL failures a minute for each provider, status,
// error type and code, then one line counting the ones it suppressed.
export const createFailureLogger = (
  options: { now?: () => number; flushIntervalMs?: number } = {}
) => {
  const now = options.now ?? Date.now;
  const entries = new Map<string, FailureEntry>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const summarize = (entry: FailureEntry, reason: SummaryReason): void => {
    if (!entry.suppressedCount) {
      return;
    }
    writers[entry.level](entry.event, {
      ...entry.fields,
      suppressedCount: entry.suppressedCount,
      summaryReason: reason,
      windowMs: now() - entry.windowStart,
    });
  };

  const flush = (reason: "window_expired" | "shutdown"): void => {
    const time = now();
    for (const [key, entry] of entries) {
      if (
        reason === "window_expired" &&
        time - entry.windowStart < LOG_INTERVAL_MS
      ) {
        continue;
      }
      summarize(entry, reason);
      entries.delete(key);
    }
    if (!entries.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const record = (
    event: FailureEvent,
    level: FailureEntry["level"],
    fields: FailureFields
  ): void => {
    const { provider, status, errorType, errorCode } = fields;
    const key = [event, provider, status, errorType, errorCode].join("\0");
    const time = now();
    let entry = entries.get(key);
    if (entry && time - entry.windowStart >= LOG_INTERVAL_MS) {
      summarize(entry, "window_expired");
      entries.delete(key);
      entry = undefined;
    }
    if (!entry) {
      if (entries.size === MAX_FAILURE_KEYS) {
        const oldest = entries.entries().next().value;
        if (oldest !== undefined) {
          summarize(oldest[1], "evicted");
          entries.delete(oldest[0]);
        }
      }
      entry = {
        event,
        level,
        fields: { provider, status, errorType, errorCode },
        windowStart: time,
        logged: 0,
        suppressedCount: 0,
      };
      entries.set(key, entry);
    }
    if (entry.logged === LINES_PER_INTERVAL) {
      entry.suppressedCount++;
      return;
    }
    entry.logged++;
    writers[level](event, fields);
    if (!timer) {
      timer = setInterval(
        () => flush("window_expired"),
        options.flushIntervalMs ?? FLUSH_INTERVAL_MS
      );
      timer.unref();
    }
  };

  return { log: record, flush: (): void => flush("shutdown") };
};
