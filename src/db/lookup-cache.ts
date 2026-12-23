import { errorLogFields, hashLogId, logWarn } from "../utils/log";
import { lookupReaderFor } from "./connect";
import type { Database } from "./index";

// Turso is a network round trip away and sometimes unreachable, so the proxy
// answers the lookups it makes on every request from memory.
//
// - A confirmed write through the repositories drops every cached row of its
//   table in this process.
// - A write that failed may still have landed, and a write that only moves a
//   refresh lock changes nothing requests use. Both make the next lookup read
//   the database first, and keep the cached row in case it can't answer.
// - The TTL bounds staleness for writes made by another process (blue/green
//   overlap) for as long as the database answers.
export type LookupTable = "api_keys" | "provider_accounts";

let generation = 0;
const dropped: Record<LookupTable, number> = {
  api_keys: 0,
  provider_accounts: 0,
};
const doubted: Record<LookupTable, number> = {
  api_keys: 0,
  provider_accounts: 0,
};

const MAX_ENTRIES = 1000;
// How long a found row can stand in for a database that fails or stalls.
export const OUTAGE_FALLBACK_MS = 60 * 60_000;
// How long a request with a cached row waits for the database before using it.
const MAX_WAIT_MS = 1000;
const RETRY_AFTER_FAILURE_MS = 5000;
const LOG_INTERVAL_MS = 5 * 60_000;

type Entry<V> = {
  value: V;
  loadedAt: number;
  dropped: number;
  doubted: number;
  failure?: { retryAt: number; doubted: number };
  loggedAt?: number | undefined;
};

type Flight<V> = {
  loading: Promise<V>;
  overdue: Promise<null>;
  dropped: number;
  doubted: number;
};

type Store<V> = {
  entries: Map<string, Entry<V>>;
  flights: Map<string, Flight<V>>;
};

export const invalidateLookupCaches = (table: LookupTable): void => {
  generation++;
  dropped[table]++;
};

export const revalidateLookupCaches = (table: LookupTable): void => {
  generation++;
  doubted[table]++;
};

export const lookupCacheGeneration = (): number => generation;

export const trackLookupWrite = async <T>(
  table: LookupTable,
  write: Promise<T>
): Promise<T> => {
  try {
    const result = await write;
    invalidateLookupCaches(table);
    return result;
  } catch (error) {
    revalidateLookupCaches(table);
    throw error;
  }
};

// Unknown keys go first, so requests with made-up keys can't push out rows
// that are needed during an outage.
const evictOne = <V>(entries: Map<string, Entry<V>>): void => {
  let [victim] = entries.keys();
  for (const [key, entry] of entries) {
    if (entry.value === null) {
      victim = key;
      break;
    }
  }
  if (victim !== undefined) {
    entries.delete(victim);
  }
};

// With `fallbackMs`, an entry is reloaded in the background from half its TTL
// on, and keeps answering past its TTL for up to that long while reloads fail.
// A null value (nothing found) never outlives its TTL.
export const createLookupCache = <V>(
  ttlMs: number,
  { table, fallbackMs = 0 }: { table?: LookupTable; fallbackMs?: number } = {}
) => {
  const stores = new WeakMap<object, Store<V>>();
  const droppedNow = () => (table ? dropped[table] : generation);
  const doubtedNow = () => (table ? doubted[table] : 0);

  const storeFor = (database: object): Store<V> => {
    let store = stores.get(database);
    if (!store) {
      store = { entries: new Map(), flights: new Map() };
      stores.set(database, store);
    }
    return store;
  };

  const isCurrent = (read: Entry<V> | Flight<V>): boolean =>
    read.dropped === droppedNow() && read.doubted === doubtedNow();

  const isFresh = (entry: Entry<V>): boolean =>
    isCurrent(entry) && Date.now() - entry.loadedAt < ttlMs;

  const canFallBack = (entry: Entry<V>): boolean =>
    entry.value !== null &&
    entry.dropped === droppedNow() &&
    Date.now() - entry.loadedAt < fallbackMs;

  const failedRecently = (entry: Entry<V>): boolean =>
    entry.failure?.doubted === doubtedNow() &&
    Date.now() < entry.failure.retryAt;

  const recordFailure = (
    key: string,
    entry: Entry<V>,
    flight: Flight<V>,
    error: unknown
  ): void => {
    const now = Date.now();
    entry.failure = {
      retryAt: now + RETRY_AFTER_FAILURE_MS,
      doubted: flight.doubted,
    };
    if (now - (entry.loggedAt ?? 0) < LOG_INTERVAL_MS) {
      return;
    }
    entry.loggedAt = now;
    logWarn("lookup_reload_failed", {
      table,
      keyHash: hashLogId(key),
      ageMs: now - entry.loadedAt,
      ...errorLogFields(error),
    });
  };

  const startLoad = (
    { entries, flights }: Store<V>,
    key: string,
    load: () => Promise<V>
  ): Flight<V> => {
    const loadedAt = Date.now();
    const cached = entries.get(key);
    const loadWithRetry = async (): Promise<V> => {
      try {
        return await load();
      } catch (error) {
        if (
          !fallbackMs ||
          (cached && canFallBack(cached)) ||
          Date.now() - loadedAt >= MAX_WAIT_MS
        ) {
          throw error;
        }
        // Nothing can stand in for this read, and a dropped connection
        // usually works again at once.
        return load();
      }
    };
    const { promise: overdue, resolve } = Promise.withResolvers<null>();
    const timer = setTimeout(() => resolve(null), MAX_WAIT_MS);

    const run = async (): Promise<V> => {
      try {
        const value = await loadWithRetry();
        if (flights.get(key) === flight && isCurrent(flight)) {
          const loggedAt = entries.get(key)?.loggedAt;
          entries.delete(key);
          if (entries.size >= MAX_ENTRIES) {
            evictOne(entries);
          }
          entries.set(key, {
            value,
            loadedAt,
            dropped: flight.dropped,
            doubted: flight.doubted,
            loggedAt,
          });
        }
        return value;
      } catch (error) {
        const entry = entries.get(key);
        if (
          flights.get(key) === flight &&
          isCurrent(flight) &&
          entry &&
          canFallBack(entry)
        ) {
          recordFailure(key, entry, flight, error);
        }
        throw error;
      } finally {
        clearTimeout(timer);
        if (flights.get(key) === flight) {
          flights.delete(key);
        }
      }
    };
    const flight: Flight<V> = {
      loading: run(),
      overdue,
      dropped: droppedNow(),
      doubted: doubtedNow(),
    };
    flights.set(key, flight);
    return flight;
  };

  // `load` reads from the database it is given, which ends stalled reads.
  const get = async (
    database: Database,
    key: string,
    load: (reader: Database) => Promise<V>
  ): Promise<V> => {
    const store = storeFor(database);
    const cached = store.entries.get(key);
    const joinLoad = (): Flight<V> => {
      const flight = store.flights.get(key);
      return flight && isCurrent(flight)
        ? flight
        : startLoad(store, key, () => load(lookupReaderFor(database)));
    };

    if (cached && isFresh(cached)) {
      if (
        canFallBack(cached) &&
        !failedRecently(cached) &&
        Date.now() - cached.loadedAt >= ttlMs / 2
      ) {
        joinLoad().loading.catch(() => undefined);
      }
      return cached.value;
    }
    const fallback = cached && canFallBack(cached) ? cached : null;
    if (fallback && failedRecently(fallback)) {
      return fallback.value;
    }

    const flight = joinLoad();
    const loaded = flight.loading.then((value) => ({ value }));
    let answer: { value: V } | null = null;
    try {
      answer = await (fallback
        ? Promise.race([loaded, flight.overdue])
        : loaded);
    } catch (error) {
      if (!fallback && isCurrent(flight)) {
        throw error;
      }
    }
    // A write during the wait may have replaced both the value this read
    // returned and the cached one.
    if (!isCurrent(flight)) {
      return get(database, key, load);
    }
    if (answer) {
      return answer.value;
    }
    return fallback && canFallBack(fallback)
      ? fallback.value
      : get(database, key, load);
  };

  return { get };
};
