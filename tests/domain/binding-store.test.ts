import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import type { Database } from "../../src/db";
import {
  deleteRevokedApiKey,
  revokeApiKey,
} from "../../src/db/repositories/api-keys";
import {
  bindingMovesQuery,
  bindingQuery,
  boundCountsQuery,
  type Binding,
} from "../../src/db/repositories/conversation-bindings";
import { deleteProviderAccount } from "../../src/db/repositories/provider-accounts";
import { apiKeys, bindingMoves, providerAccounts } from "../../src/db/schema";
import {
  bindingIdForSession,
  classifyTurn,
  compactionDigest,
  mainFingerprint,
  readConversationRequest,
} from "../../src/domain/providers/conversation-request";
import {
  bindingStoreFor,
  createBindingStore,
} from "../../src/domain/routing/binding-store";
import { createResetDatabase } from "../helpers/reset-database";

const session = (key: string, agent?: string) => ({
  id: bindingIdForSession(key, "claude", "session", agent),
  apiKeyId: key,
  provider: "claude" as const,
  providerAccountId: "a",
  client: "opencode" as const,
});
const allow = (id: string) => id;
const source = session("key1");
const account = (id: string) => ({
  id,
  provider: "claude" as const,
  accessToken: "fake",
  createdAt: 1,
  updatedAt: 1,
  expiresAt: Date.now() + 60_000,
});
const marker = (tokens: number) => ({
  type: "compaction",
  content: `marker${tokens}`,
});
const request = (tokens: number) => {
  const turn = readConversationRequest("claude", {
    apiKeyId: source.apiKeyId,
    headers: new Headers({ "x-opencode-session-id": "session" }),
    body: {
      system: `system${tokens}`,
      tools: [{ name: "tool" }],
      messages: [{ role: "assistant", content: [marker(tokens)] }],
    },
  });
  if (!turn) throw new Error("Missing session");
  return turn;
};
const observation = (
  startedAt: number,
  tokens: number,
  providerAccountId = "a"
) => {
  const turn = request(tokens);
  return {
    startedAt,
    providerAccountId,
    main: {
      contextTokens: tokens,
      cachedTokens: tokens - 100,
      fingerprint: mainFingerprint(turn, tokens),
      firstItemHash: turn.firstItemHash,
      compactionDigest: compactionDigest(marker(tokens)),
    },
  };
};

const delayBatch = (database: Database, committed = false) => {
  const gate = Promise.withResolvers<undefined>();
  const batch = database.$client.batch.bind(database.$client);
  let late: Promise<unknown> | undefined;
  const spy = spyOn(database.$client, "batch").mockImplementationOnce(
    (...args) => {
      const request = committed
        ? batch(...args)
        : gate.promise.then(() => batch(...args));
      late = request;
      return gate.promise.then(() => request);
    }
  );
  return async () => {
    spy.mockRestore();
    gate.resolve(undefined);
    await late;
  };
};

describe("conversation bindings", () => {
  let fixture: Awaited<ReturnType<typeof createResetDatabase>>;
  let database: Database;
  let store: ReturnType<typeof createBindingStore>;
  let contender: typeof store;
  let row: Binding;

  beforeEach(async () => {
    fixture = await createResetDatabase();
    database = fixture.database;
    await database.batch([
      database.delete(bindingMoves),
      database.delete(apiKeys),
      database.insert(apiKeys).values(
        ["key1", "key2"].map((id) => ({
          id,
          key: `fake-${id}`,
          createdAt: 1,
        }))
      ),
      database.insert(providerAccounts).values(["a", "b", "c"].map(account)),
    ]);
    store = bindingStoreFor(database);
    contender = bindingStoreFor(fixture.contender);
    const created = await store.create(source, allow);
    if (!created.binding) throw new Error("Expected a binding");
    row = created.binding;
  });

  afterEach(async () => {
    setSystemTime();
    await store.shutdown();
    await contender.shutdown();
    await database.batch([
      database.delete(apiKeys),
      database.delete(bindingMoves),
    ]);
    await fixture.close();
  });

  test("repeated creates converge without sharing an agent or another key's session", async () => {
    await contender.create({ ...source, providerAccountId: "b" }, allow);
    await store.create({ ...session("key2"), providerAccountId: "b" }, allow);
    await store.create(
      { ...session("key1", "child"), parentId: row.id },
      allow
    );
    expect((await contender.get(row.id)).binding).toEqual(row);
    expect(await boundCountsQuery(database, "key1")).toEqual([
      { provider: "claude", providerAccountId: "a", bound: 2 },
    ]);
  });

  test("a deleted Codex seat still owns its sealed conversation until key deletion", async () => {
    await database.insert(providerAccounts).values(
      ["owner", "other"].map((id) => ({
        ...account(id),
        provider: "codex" as const,
      }))
    );
    const input = {
      ...source,
      id: bindingIdForSession("key1", "codex", "thread"),
      provider: "codex" as const,
      providerAccountId: "owner",
    };
    const original = await store.create(input, allow);
    expect(original.applied).toBe(true);
    await deleteProviderAccount(database, "owner");
    expect((await contender.get(input.id)).binding).toEqual(original.binding);
    const retry = await contender.create(
      { ...input, providerAccountId: "other" },
      () => null
    );
    expect(retry.binding).toEqual(original.binding);
    await revokeApiKey(database, input.apiKeyId, Date.now());
    await deleteRevokedApiKey(database, input.apiKeyId);
    expect(await bindingQuery(database, input.id)).toEqual([]);
  });

  test("stale routing choices cannot create or move a binding onto an unavailable seat", async () => {
    await database.insert(providerAccounts).values([
      { ...account("disabled"), enabled: false },
      { ...account("reauth"), lastRefreshStatus: "reauthorize" },
      { ...account("expired"), expiresAt: 1 },
      { ...account("wrong-provider"), provider: "codex" },
    ]);
    for (const id of [
      "disabled",
      "reauth",
      "expired",
      "wrong-provider",
      "absent",
    ]) {
      const attempt = await store.create(
        { ...session("key2"), providerAccountId: id },
        allow
      );
      expect(attempt.binding).toBeNull();
      expect((await store.move(row, id, "manual", allow)).binding).toEqual(row);
    }
    expect(await bindingMovesQuery(database)).toEqual([]);
  });

  test("retaining an opening owner cannot authorize an excluded replacement during reconciliation", async () => {
    await database.insert(providerAccounts).values({
      ...account("excluded"),
      pooled: false,
    });
    const result = await store.create(
      session("key2"),
      () => "excluded",
      "insert-only"
    );
    expect(result.binding?.providerAccountId).toBe("a");
    expect(await bindingMovesQuery(database)).toEqual([]);
  });

  test("two stores racing a move adopt the same winner with one history entry", async () => {
    const results = await Promise.all([
      store.move(row, "b", "manual", allow),
      contender.move(row, "c", "idle", allow),
    ]);
    const moves = await bindingMovesQuery(database);
    expect(moves).toHaveLength(1);
    const [history] = moves;
    expect(results.filter((result) => result.applied)).toHaveLength(1);
    for (const result of results) {
      expect(result.binding).toMatchObject({
        version: row.version + 1,
        lastMoveId: history?.id,
        providerAccountId: history?.toAccountId,
      });
    }
  });

  test("a cold store recovers mid-conversation and serves later turns from memory", async () => {
    const moved = await store.move(row, "b", "manual", allow);
    if (!moved.binding) throw new Error("Missing winner");
    store.touch(moved.binding, observation(row.createdAt + 100, 8000, "b"));
    await store.flush();
    const restored = await contender.get(row.id);
    expect(restored.binding).toMatchObject({
      providerAccountId: "b",
      version: moved.binding.version,
      contextTokens: 8000,
      compactionPending: moved.binding.version,
    });
    const reads = spyOn(fixture.contender.$client, "execute");
    try {
      setSystemTime(row.createdAt + 60_000);
      expect(await contender.get(row.id)).toEqual(restored);
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
  });

  test("a stalled lookup neither delays cached turns nor freezes other conversations", async () => {
    store = createBindingStore(database, { waitMs: 10 });
    await store.get(row.id);
    const other = await contender.create(session("key2"), allow);
    const stalled = Promise.withResolvers<never>();
    const spy = spyOn(database.$client, "execute").mockImplementationOnce(
      () => stalled.promise
    );
    try {
      const slow = store.get(session("key1", "child").id);
      expect(await Promise.race([slow, store.get(row.id)])).toMatchObject({
        status: "settled",
        binding: row,
      });
      expect((await slow).status).toBe("frozen");
      expect((await store.get(row.id)).status).toBe("settled");
      expect((await store.get(session("key2").id)).binding).toEqual(
        other.binding
      );
    } finally {
      stalled.reject(new Error("unavailable"));
      spy.mockRestore();
    }
  });

  test.each([true, false])(
    "a new primary supersedes a pending move only if the target becomes forbidden (allowed: %s)",
    async (stillAllowed) => {
      let primary = "b";
      let allowed = true;
      const release = delayBatch(database);
      const move = store.move(row, primary, "idle", (id) =>
        id === "b" && !allowed ? primary : id
      );
      try {
        primary = "c";
        allowed = stillAllowed;
        expect(await store.move(row, primary, "idle", allow)).toMatchObject({
          applied: false,
          status: "pending",
          binding: row,
          targetId: "b",
        });
      } finally {
        await release();
      }
      const result = await move;
      expect(result.binding?.providerAccountId).toBe(allowed ? "b" : "c");
      expect((await store.get(row.id)).binding).toEqual(result.binding);
      expect(await bindingQuery(database, row.id)).toEqual([result.binding]);
    }
  );

  test("lost CAS immediately moves off a newly forbidden winner", async () => {
    await contender.move(row, "c", "manual", allow);
    const result = await store.move(row, "b", "failover", (id) =>
      id === "c" ? "b" : id
    );
    expect(result.applied).toBe(false);
    expect(result.binding).toMatchObject({
      version: row.version + 2,
      providerAccountId: "b",
    });
    expect(await bindingMovesQuery(database)).toContainEqual(
      expect.objectContaining({
        fromAccountId: "c",
        toAccountId: "b",
        cause: "hard_override",
      })
    );
  });

  test("an old lookup finishing after a move cannot repopulate the cache", async () => {
    const client = fixture.contender.$client;
    const execute = client.execute.bind(client);
    const selected = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const spy = spyOn(client, "execute").mockImplementationOnce(
      async (statement) => {
        const result = await execute(statement);
        selected.resolve(undefined);
        await release.promise;
        return result;
      }
    );
    try {
      const lookup = contender.get(row.id);
      await selected.promise;
      const moved = await contender.move(row, "b", "manual", allow);
      release.resolve(undefined);
      expect((await lookup).binding).toEqual(moved.binding);
      expect((await contender.get(row.id)).binding).toEqual(moved.binding);
    } finally {
      release.resolve(undefined);
      spy.mockRestore();
    }
  });

  test("a provisional create retries and adopts a competing placement", async () => {
    store = createBindingStore(database, {
      waitMs: 5,
      fenceMs: 30,
      retryMs: 1,
    });
    const input = session("key2");
    const adopted = Promise.withResolvers<string>();
    const release = delayBatch(database);
    let winner: Binding | null;
    try {
      const provisional = await store.create(input, (id) => {
        adopted.resolve(id);
        return id;
      });
      expect(provisional.status).toBe("provisional");
      const result = await contender.create(
        { ...input, providerAccountId: "b" },
        allow
      );
      winner = result.binding;
      expect(await adopted.promise).toBe("b");
    } finally {
      await release();
    }
    expect((await store.get(input.id)).binding).toEqual(winner);
    expect(await bindingQuery(database, input.id)).toEqual([winner]);
  });

  test.each([true, false])(
    "a timed-out write cannot undo the fence (already committed: %s)",
    async (committed) => {
      store = createBindingStore(database, { fenceMs: 20 });
      const release = delayBatch(database, committed);
      let winner: Binding | null;
      try {
        const move = store.move(
          row,
          "b",
          "manual",
          committed ? allow : () => null
        );
        expect((await store.get(row.id)).status).toBe("pending");
        expect((await store.move(row, "c", "idle", allow)).applied).toBe(false);
        if (!committed)
          await deleteProviderAccount(fixture.contender, row.providerAccountId);
        winner = (await move).binding;
        expect(winner).toMatchObject({
          providerAccountId: committed ? "b" : "a",
          version: row.version + 1,
        });
      } finally {
        await release();
      }
      expect(await bindingQuery(database, row.id)).toEqual([winner]);
      expect(await bindingMovesQuery(database)).toHaveLength(committed ? 1 : 0);
    }
  );

  test.each([false, true])(
    "a timed-out forced move settles on an excluded primary (competing move: %s)",
    async (competing) => {
      await database.insert(providerAccounts).values({
        ...account("primary"),
        isPrimary: true,
        pooled: false,
      });
      store = createBindingStore(database, { fenceMs: 20 });
      const release = delayBatch(database);
      try {
        const move = store.move(
          row,
          "primary",
          "hard_override",
          () => "primary",
          true
        );
        if (competing) await contender.move(row, "b", "manual", allow);
        expect(await move).toMatchObject({
          status: "settled",
          binding: { providerAccountId: "primary" },
        });
      } finally {
        await release();
      }
      expect(await bindingQuery(database, row.id)).toMatchObject([
        {
          providerAccountId: "primary",
          version: row.version + (competing ? 2 : 1),
        },
      ]);
    }
  );

  test("an uncertain move fences onto a safe target when the source is forbidden", async () => {
    const spy = spyOn(database.$client, "batch").mockRejectedValueOnce(
      new Error("lost response")
    );
    try {
      const result = await store.move(row, "b", "failover", (id) =>
        id === "a" ? "c" : id
      );
      expect(result.binding?.providerAccountId).toBe("c");
      expect(await bindingMovesQuery(database)).toMatchObject([
        { fromAccountId: "a", toAccountId: "c" },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test("an outage freezes known bindings and keeps unknown creates provisional", async () => {
    store = createBindingStore(database, { waitMs: 10 });
    await store.get(row.id);
    const spy = spyOn(database.$client, "batch").mockRejectedValue(
      new Error("unavailable")
    );
    try {
      const provisional = await store.create(session("key2"), allow);
      expect(provisional.status).toBe("provisional");
      expect((await store.get(row.id)).status).toBe("frozen");
      expect(await store.move(row, "b", "idle", allow)).toMatchObject({
        applied: false,
        binding: row,
      });
    } finally {
      spy.mockRestore();
    }
    expect(await bindingQuery(database, row.id)).toEqual([row]);
  });

  test("late same-version and side responses preserve newer main stats and marker across processes", async () => {
    const start = row.createdAt;
    store.touch(row, observation(start + 20, 8000));
    store.touch(row, observation(start + 10, 4000));
    store.touch(row, { providerAccountId: "a", startedAt: start + 30 });
    const estimate = store.estimate(row.id, row);
    expect(estimate.binding).toMatchObject({
      lastSeenAt: start + 30,
      lastMainAt: start + 20,
      contextTokens: 8000,
      cachedTokens: 7900,
      compactionPending: row.version,
      compactionHash: request(8000).compactionDigests[0],
      firstItemHash: request(8000).firstItemHash,
    });
    expect(classifyTurn(request(8000), estimate.binding)).toBe("main");
    expect(await bindingQuery(database, row.id)).toEqual([row]);
    await store.flush();
    contender.touch(row, observation(start + 15, 6000));
    await contender.shutdown();
    expect(await bindingQuery(database, row.id)).toEqual([estimate.binding]);
  });

  test("a move carries buffered context but clears the marker and rejects the old stream", async () => {
    await contender.get(row.id);
    store.touch(row, observation(row.createdAt + 5, 8000));
    const move = await store.move(row, "b", "compaction", allow);
    expect(move.binding).toMatchObject({
      contextTokens: 8000,
      compactionHash: null,
      compactionPending: null,
    });
    expect(await bindingMovesQuery(database)).toMatchObject([
      { contextTokens: 8000 },
    ]);
    if (!move.binding) throw new Error("Missing winner");
    store.touch(move.binding, observation(row.createdAt + 30, 5000, "b"));
    await store.flush();
    const updated = (await store.get(row.id)).binding;
    expect(updated).toMatchObject({
      contextTokens: 5000,
      compactionPending: move.binding.version,
      lastMainAt: row.createdAt + 30,
    });
    contender.touch(row, observation(row.createdAt + 40, 9000));
    await contender.flush();
    contender.touch(row, observation(row.createdAt + 50, 10000));
    expect((await contender.get(row.id)).binding).toEqual(updated);
    expect(await bindingQuery(database, row.id)).toEqual([updated]);
  });

  test("expiry and re-creation cannot revive a stale writer", async () => {
    await store.prune(row.lastSeenAt + 31 * 24 * 3600_000);
    expect((await store.get(row.id)).binding).toBeNull();
    const fresh = await store.create(source, allow);
    expect((await contender.move(row, "b", "manual", allow)).applied).toBe(
      false
    );
    expect(await bindingQuery(database, row.id)).toEqual([fresh.binding]);
  });
});
