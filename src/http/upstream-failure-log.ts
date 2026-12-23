import type { Provider } from "../db/schema";
import { readUpstreamErrorFields } from "../providers/proxies/upstream-error";
import type { ProxyEndpoint } from "../providers/proxy-endpoints";
import { hashLogId, logError, logWarn } from "../utils/log";

const LOG_INTERVAL_MS = 60_000;
const MAX_LINES_PER_WINDOW = 10;
const MAX_FAILURE_KEYS = 256;
const FLUSH_INTERVAL_MS = 1000;

type UpstreamFailureFields = {
  provider: Provider;
  providerAccountId: string;
  apiKeyId: string;
  endpoint: ProxyEndpoint;
  status: number;
  payload: unknown;
  elapsedMs: number;
  requestId: string | null;
};

type FailureEntry = {
  fields: { provider: Provider; status: number; errorCode: string | null };
  loggedAt: number;
  count: number;
};

type SummaryReason = "window_expired" | "evicted" | "shutdown";

export const createUpstreamFailureLogger = (
  options: { now?: () => number; flushIntervalMs?: number } = {}
) => {
  const now = options.now ?? Date.now;
  const entries = new Map<string, FailureEntry>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const summarize = (entry: FailureEntry, reason: SummaryReason): void => {
    if (entry.count <= MAX_LINES_PER_WINDOW) {
      return;
    }
    const log = entry.fields.status >= 500 ? logError : logWarn;
    log("proxy_upstream_response_failed", {
      ...entry.fields,
      suppressedCount: entry.count - MAX_LINES_PER_WINDOW,
      summaryReason: reason,
      windowMs: now() - entry.loggedAt,
    });
  };

  const flush = (reason: "window_expired" | "shutdown"): void => {
    const time = now();
    for (const [key, entry] of entries) {
      if (
        reason === "window_expired" &&
        time - entry.loggedAt < LOG_INTERVAL_MS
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

  const record = (fields: UpstreamFailureFields): void => {
    const { provider, status } = fields;
    const { errorType, errorCode } = readUpstreamErrorFields(fields.payload);
    const key = [provider, status, errorCode].join("\0");
    const time = now();
    let entry = entries.get(key);
    if (!entry || time - entry.loggedAt >= LOG_INTERVAL_MS) {
      if (entry) {
        summarize(entry, "window_expired");
      } else if (entries.size === MAX_FAILURE_KEYS) {
        const oldest = entries.entries().next().value;
        if (oldest !== undefined) {
          summarize(oldest[1], "evicted");
          entries.delete(oldest[0]);
        }
      }
      entry = {
        fields: { provider, status, errorCode },
        loggedAt: time,
        count: 0,
      };
      entries.set(key, entry);
    }
    entry.count++;
    if (entry.count > MAX_LINES_PER_WINDOW) return;

    const log = status >= 500 ? logError : logWarn;
    log("proxy_upstream_response_failed", {
      ...entry.fields,
      errorType,
      endpoint: fields.endpoint,
      elapsedMs: fields.elapsedMs,
      providerAccountIdHash: hashLogId(fields.providerAccountId),
      apiKeyIdHash: hashLogId(fields.apiKeyId),
      requestIdHash: hashLogId(fields.requestId),
    });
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
