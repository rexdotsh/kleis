import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { Database } from "../../db";
import {
  type Binding,
  type BindingTouch,
  type MoveCause,
  bindingQuery,
  compareAndMove,
  insertBinding,
  pruneBindings,
  writeBindingTouches,
} from "../../db/repositories/conversation-bindings";
import { logWarn } from "../../utils/log";
import type { mainFingerprint } from "../providers/conversation-request";

const WRITE_BACKOFF_MS = 5000;
const FLUSH_MS = 5000;
const MAX_BINDINGS = 4096;
const MAX_IN_FLIGHT = 128;
const BATCH_SIZE = 100;
const RETENTION_MS = 30 * 24 * 60 * 60_000;

const requireDigest = (hash: string) => {
  if (!/^[0-9a-f]{64}$/.test(hash))
    throw new Error("Expected a SHA-256 digest");
  return hash;
};

type Placement = Pick<
  Binding,
  "id" | "apiKeyId" | "provider" | "providerAccountId" | "client"
> & { parentId?: string | null };

const provisionalBinding = (input: Placement): Binding => {
  const now = Date.now();
  return {
    id: requireDigest(input.id),
    apiKeyId: input.apiKeyId,
    provider: input.provider,
    providerAccountId: input.providerAccountId,
    client: input.client,
    parentId: input.parentId == null ? null : requireDigest(input.parentId),
    // A deleted and recreated conversation must reject the old incarnation's
    // in-flight touches, CAS writes and manual expectedVersion.
    version: randomInt(1, 2 ** 48),
    lastMoveId: null,
    compactionPending: null,
    compactionHash: null,
    mainSystemHash: null,
    mainToolsHash: null,
    firstItemHash: null,
    contextTokens: 0,
    cachedTokens: 0,
    createdAt: now,
    boundAt: now,
    lastSeenAt: now,
    lastMainAt: null,
  };
};

export type BindingState = {
  status: "settled" | "pending" | "unsettled" | "provisional" | "frozen";
  binding: Binding | null;
  targetId: string | null;
};

// Consult current eligibility: return the same id if allowed, an allowed
// replacement otherwise, or null if there is no route.
export type ResolveAccount = (
  id: string
) => string | null | Promise<string | null>;

type WriteResult = BindingState & { applied: boolean };
type Operation = {
  state: BindingState;
  done: Promise<WriteResult>;
  creating?: Promise<WriteResult | undefined>;
};
// A remembered owner can keep its seat, but cannot authorize a replacement.
type ExplicitPlacement = boolean | "insert-only";
const newChange = (
  from: Binding,
  to: string,
  cause: MoveCause | null,
  explicit?: ExplicitPlacement
) => ({
  from,
  to,
  cause,
  explicit: explicit === "insert-only" ? undefined : explicit,
  explicitInsert: !!explicit,
  token: crypto.randomUUID(),
});
type Change = ReturnType<typeof newChange>;

export type BindingObservation = {
  providerAccountId: string;
  startedAt: number;
  main?: {
    contextTokens: number;
    cachedTokens: number;
    fingerprint?: ReturnType<typeof mainFingerprint>;
    firstItemHash?: string;
    // Omitted preserves the marker; null consumes it.
    compactionDigest?: string | null | undefined;
  };
};

const toTouch = (
  row: Binding,
  { startedAt, main }: BindingObservation
): BindingTouch => {
  const touch: BindingTouch = {
    id: row.id,
    providerAccountId: row.providerAccountId,
    version: row.version,
    lastSeenAt: startedAt,
  };
  if (!main) return touch;
  const { fingerprint, firstItemHash, compactionDigest } = main;
  touch.main = {
    lastMainAt: startedAt,
    contextTokens: main.contextTokens,
    cachedTokens: main.cachedTokens,
  };
  if (fingerprint) {
    touch.main.mainSystemHash = requireDigest(fingerprint.mainSystemHash);
    touch.main.mainToolsHash = requireDigest(fingerprint.mainToolsHash);
  }
  if (firstItemHash !== undefined)
    touch.main.firstItemHash = requireDigest(firstItemHash);
  if (compactionDigest !== undefined) {
    touch.main.compactionHash =
      compactionDigest === null ? null : requireDigest(compactionDigest);
    touch.main.compactionPending =
      compactionDigest === null ? null : row.version;
  }
  return touch;
};

const overlay = (row: Binding, touch: BindingTouch): Binding => {
  if (
    row.id !== touch.id ||
    row.version !== touch.version ||
    row.providerAccountId !== touch.providerAccountId
  )
    return row;
  const main = touch.main;
  const newer =
    main && (row.lastMainAt === null || row.lastMainAt < main.lastMainAt);
  if (!newer && row.lastSeenAt >= touch.lastSeenAt) return row;
  return {
    ...row,
    ...(newer && main),
    lastSeenAt: Math.max(row.lastSeenAt, touch.lastSeenAt),
  };
};

const within = async <T>(
  promise: Promise<T>,
  ms: number
): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

export const createBindingStore = (
  database: Database,
  options: {
    waitMs?: number;
    fenceMs?: number;
    retryMs?: number;
  } = {}
) => {
  const waitMs = options.waitMs ?? 2000;
  const fenceMs = options.fenceMs ?? 10_000;
  const stop = new AbortController();
  const cache = new Map<string, Binding>();
  const loading = new Map<string, Promise<BindingState>>();
  const operations = new Map<string, Operation>();
  const touches: BindingTouch[] = [];
  let outstandingReads = 0;
  let flushing: Promise<void> | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let frozenUntil = 0;

  const remember = (id: string, binding: Binding | null) => {
    cache.delete(id);
    if (binding) {
      const oldest = cache.keys().next();
      if (cache.size >= MAX_BINDINGS && !oldest.done)
        cache.delete(oldest.value);
      cache.set(id, binding);
    }
  };

  const snapshot = (binding: Binding | null): BindingState => ({
    status: Date.now() < frozenUntil ? "frozen" : "settled",
    binding,
    targetId: null,
  });

  // The caller can batch the durable read with counts. Estimates never warm
  // the cache, start writes, or consume markers.
  const estimate = (id: string, durable: Binding | null): BindingState => {
    const active = operations.get(id);
    if (active) return { ...active.state };
    return snapshot(durable && touches.reduce(overlay, durable));
  };

  // Concurrent first turns share the creator's bounded wait: another process
  // may already own the conversation on a different account.
  const join = async (active: Operation) => ({
    ...((await active.creating) ?? active.state),
    applied: false,
  });

  const get = async (id: string): Promise<BindingState> => {
    const active = operations.get(id);
    if (active) return join(active);
    const cached = cache.get(id);
    if (cached && cached.lastSeenAt >= Date.now() - RETENTION_MS)
      return snapshot(cached);
    const pending = loading.get(id);
    if (pending) return pending;
    const unavailable: BindingState = {
      status: "frozen",
      binding: cached ?? null,
      targetId: null,
    };
    if (outstandingReads >= MAX_IN_FLIGHT || Date.now() < frozenUntil)
      return unavailable;
    const load = async () => {
      try {
        outstandingReads++;
        const read = bindingQuery(database, id)
          .execute()
          .finally(() => {
            outstandingReads--;
          });
        const rows = await within(read, waitMs).catch(() => undefined);
        if (operations.has(id) || cached !== cache.get(id)) {
          return estimate(id, cache.get(id) ?? null);
        }
        if (!rows) return unavailable;
        const state = estimate(id, rows[0] ?? null);
        remember(id, state.binding);
        return state;
      } finally {
        loading.delete(id);
      }
    };
    const result = load();
    loading.set(id, result);
    return result;
  };

  // A timeout only stops waiting. Limit the underlying requests too, leaving
  // room for a fence while the original batch is still running.
  let outstanding = 0;
  const persist = async (change: Change) => {
    const { from, to, cause, token, explicit } = change;
    if (outstanding >= MAX_IN_FLIGHT * 2) throw new Error("Binding store busy");
    outstanding++;
    try {
      const at = Date.now();
      return cause
        ? await compareAndMove(database, from, to, cause, token, at, explicit)
        : await insertBinding(database, from, change.explicitInsert);
    } finally {
      outstanding--;
    }
  };

  const reconcile = async (
    initial: Change,
    state: BindingState,
    resolve: ResolveAccount
  ): Promise<WriteResult> => {
    const { id } = initial.from;
    let change = initial;
    let fence = false;
    let retryMs = options.retryMs ?? 1000;
    while (!stop.signal.aborted) {
      const { from } = change;
      try {
        if (fence) {
          const to =
            (await resolve(from.providerAccountId)) ?? from.providerAccountId;
          change = newChange(from, to, "hard_override", initial.explicit);
        }
        const row = await within(persist(change), fenceMs);
        if (row === undefined) throw new Error("Binding write timed out");
        if (fence && row?.version === from.version)
          throw new Error("Fence target unavailable");
        frozenUntil = 0;
        if (!row) {
          remember(id, null);
          return { ...snapshot(null), applied: false };
        }
        const replacement = await resolve(row.providerAccountId);
        const rejectedTarget =
          change.cause &&
          row.version === from.version &&
          replacement === change.to;
        if (
          !replacement ||
          replacement === row.providerAccountId ||
          rejectedTarget
        ) {
          const binding = touches.reduce(overlay, row);
          remember(id, binding);
          const applied = initial.cause
            ? row.lastMoveId === initial.token
            : row.version === initial.from.version;
          return { ...snapshot(binding), applied };
        }
        state.binding = row;
        state.targetId = replacement;
        state.status = "pending";
        change = newChange(row, replacement, "hard_override", initial.explicit);
        fence = false;
      } catch {
        frozenUntil = Date.now() + WRITE_BACKOFF_MS;
        if (change.cause) state.status = "unsettled";
        // A move with an unknown outcome gets an immediate fence. Subsequent
        // fences use the same expected version; creates retry the same insert.
        if (!change.cause || fence) {
          await delay(retryMs, undefined, {
            ref: false,
            signal: stop.signal,
          }).catch(() => undefined);
          retryMs = Math.min(retryMs * 2, 30_000);
        }
        fence = change.cause !== null;
      }
    }
    return { ...state, applied: false };
  };

  const write = async (
    row: Binding,
    targetId: string,
    cause: MoveCause | null,
    resolve: ResolveAccount,
    explicit?: ExplicitPlacement
  ): Promise<WriteResult> => {
    const { id } = row;
    const active = operations.get(id);
    if (active) return join(active);
    const source = cause ? touches.reduce(overlay, row) : row;
    if (cause && source.providerAccountId === targetId)
      return { ...snapshot(source), applied: false };
    if (
      operations.size >= MAX_IN_FLIGHT ||
      (cause && Date.now() < frozenUntil)
    ) {
      return {
        status: cause ? "frozen" : "provisional",
        binding: source,
        targetId,
        applied: false,
      };
    }
    const state: BindingState = {
      status: cause ? "pending" : "provisional",
      binding: source,
      targetId,
    };
    const change = newChange(source, targetId, cause, explicit);
    const done = reconcile(change, state, resolve).finally(() =>
      operations.delete(id)
    );
    const waiting = within(done, waitMs);
    operations.set(id, { state, done, ...(!cause && { creating: waiting }) });
    const result = await waiting;
    if (result) return result;
    if (state.status === "pending") state.status = "unsettled";
    return { ...state, applied: false };
  };

  const drain = async () => {
    while (touches.length) {
      const batch = touches.slice(0, BATCH_SIZE);
      try {
        const results = await writeBindingTouches(database, batch);
        touches.splice(0, batch.length);
        for (const [index, touch] of batch.entries()) {
          const cached = cache.get(touch.id);
          if (cached?.version !== touch.version) continue;
          // No returned row means another writer moved or deleted the binding.
          const row = results[index]?.[0];
          remember(touch.id, row ? touches.reduce(overlay, row) : null);
        }
      } catch {
        frozenUntil = Date.now() + WRITE_BACKOFF_MS;
        logWarn("binding_flush_failed", { rows: batch.length });
        return;
      }
    }
  };

  const flush = async (): Promise<void> => {
    while (flushing) await flushing;
    if (!touches.length) return;
    flushing = drain().finally(() => {
      flushing = null;
    });
    await flushing;
  };

  const touch = (row: Binding, observation: BindingObservation) => {
    if (
      row.providerAccountId !== observation.providerAccountId ||
      touches.length >= MAX_BINDINGS
    )
      return;
    const cached = cache.get(row.id);
    const active = operations.get(row.id)?.state;
    const current = active?.binding ?? cached ?? row;
    const change = toTouch(row, observation);
    const updated = overlay(current, change);
    if (updated === current) return;
    touches.push(change);
    if (active) active.binding = updated;
    // A late stream cannot re-warm an evicted or invalidated owner.
    if (cached) remember(row.id, updated);
    scheduleFlush();
  };

  const scheduleFlush = () => {
    if (flushTimer || stop.signal.aborted || !touches.length) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      flush()
        .finally(scheduleFlush)
        .catch(() => undefined);
    }, FLUSH_MS);
    flushTimer.unref();
  };

  return {
    get,
    estimate,
    touch,
    flush,
    create: (
      input: Placement,
      resolve: ResolveAccount,
      explicit?: ExplicitPlacement
    ) => {
      const row = provisionalBinding(input);
      return write(row, row.providerAccountId, null, resolve, explicit);
    },
    move: (
      from: Binding,
      to: string,
      cause: MoveCause,
      resolve: ResolveAccount,
      explicit?: boolean
    ) => write(from, to, cause, resolve, explicit),
    async prune(now = Date.now()) {
      await flush();
      if (touches.length) return;
      const cutoff = now - RETENTION_MS;
      await pruneBindings(database, cutoff);
      for (const [id, entry] of cache)
        if (entry.lastSeenAt < cutoff) cache.delete(id);
    },
    async shutdown() {
      clearTimeout(flushTimer);
      stop.abort();
      await within(
        Promise.all(Array.from(operations.values(), (op) => op.done)),
        waitMs
      );
      await flush();
    },
  };
};

const stores = new WeakMap<Database, ReturnType<typeof createBindingStore>>();
export const bindingStoreFor = (database: Database) => {
  let store = stores.get(database);
  if (!store) {
    store = createBindingStore(database);
    stores.set(database, store);
  }
  return store;
};
