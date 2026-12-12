import { and, count, desc, eq, lt, sql, type SQLWrapper } from "drizzle-orm";

import type { Database } from "../index";
import { bindingMoves, conversationBindings as bindings } from "../schema";

export type Binding = typeof bindings.$inferSelect;
export type MoveCause = typeof bindingMoves.$inferSelect.cause;

export const bindingQuery = (database: Database, id: string) =>
  database.select().from(bindings).where(eq(bindings.id, id));

export const boundCountsQuery = (database: Database, apiKeyId: string) =>
  database
    .select({
      provider: bindings.provider,
      providerAccountId: bindings.providerAccountId,
      bound: count(),
    })
    .from(bindings)
    .where(eq(bindings.apiKeyId, apiKeyId))
    .groupBy(bindings.provider, bindings.providerAccountId);

export const bindingsQuery = (database: Database, limit = 100) =>
  database
    .select()
    .from(bindings)
    .orderBy(desc(bindings.lastSeenAt))
    .limit(limit);

export const bindingMovesQuery = (database: Database, limit = 100) =>
  database
    .select()
    .from(bindingMoves)
    .orderBy(desc(bindingMoves.at))
    .limit(limit);

const eligibleTarget = (row: Binding, to: string, explicit: boolean) => {
  const healthy = sql`provider = ${row.provider}
    and enabled = 1 and last_refresh_status is not 'reauthorize'
    and (provider <> 'claude' or expires_at > ${Date.now()})`;
  // An opt-out can land while the binding batch is in flight. An excluded
  // automatic target must itself be pinned, with no healthy included pin.
  const automatic = sql`pooled = 1 or (
    select max(id = ${to}) and not max(pooled) from provider_accounts
    where ${healthy} and id in (
      select value from api_keys, json_each(account_scope_json) where api_keys.id = ${row.apiKeyId}
    )
  )`;
  return sql`exists (
    select 1 from provider_accounts where id = ${to} and ${healthy}
      ${explicit ? sql`` : sql`and (${automatic})`}
  )`;
};

export const insertBinding = async (
  database: Database,
  row: Binding,
  explicit = false
) => {
  const [, rows] = await database.batch([
    database.run(sql`
      insert into conversation_bindings (id, api_key_id, provider, provider_account_id,
        parent_id, client, version, created_at, bound_at, last_seen_at)
      select ${row.id}, ${row.apiKeyId}, ${row.provider}, ${row.providerAccountId},
        ${row.parentId}, ${row.client}, ${row.version}, ${row.createdAt}, ${row.boundAt}, ${row.lastSeenAt}
      where exists (select 1 from api_keys where id = ${row.apiKeyId})
        and ${eligibleTarget(row, row.providerAccountId, explicit)}
      on conflict (id) do nothing`),
    bindingQuery(database, row.id),
  ]);
  return rows[0] ?? null;
};

export type BindingTouch = Pick<
  Binding,
  "id" | "version" | "providerAccountId" | "lastSeenAt"
> & {
  main?: Pick<Binding, "contextTokens" | "cachedTokens"> & {
    lastMainAt: number;
    mainSystemHash?: string;
    mainToolsHash?: string;
    firstItemHash?: string;
    compactionHash?: string | null;
    compactionPending?: number | null;
  };
};

const matches = (row: BindingTouch) =>
  and(
    eq(bindings.id, row.id),
    eq(bindings.version, row.version),
    eq(bindings.providerAccountId, row.providerAccountId)
  );

// A later turn can finish first, including on another process. Compare request
// start times, not response or flush times, for every piece of main state.
const mainChanges = (main: BindingTouch["main"] | Binding) => {
  if (main?.lastMainAt == null) return {};
  const newer = sql`(${bindings.lastMainAt} is null or ${bindings.lastMainAt} < ${main.lastMainAt})`;
  const update = (
    column: SQLWrapper,
    value: string | number | null | undefined
  ) =>
    value === undefined
      ? undefined
      : sql`case when ${newer} then ${value} else ${column} end`;
  return {
    lastMainAt: update(bindings.lastMainAt, main.lastMainAt),
    contextTokens: update(bindings.contextTokens, main.contextTokens),
    cachedTokens: update(bindings.cachedTokens, main.cachedTokens),
    mainSystemHash: update(
      bindings.mainSystemHash,
      main.mainSystemHash ?? undefined
    ),
    mainToolsHash: update(
      bindings.mainToolsHash,
      main.mainToolsHash ?? undefined
    ),
    firstItemHash: update(
      bindings.firstItemHash,
      main.firstItemHash ?? undefined
    ),
    compactionHash: update(bindings.compactionHash, main.compactionHash),
    compactionPending: update(
      bindings.compactionPending,
      main.compactionPending
    ),
  };
};

export const compareAndMove = async (
  database: Database,
  from: Binding,
  to: string,
  cause: MoveCause,
  moveId: string,
  at: number,
  explicit = cause === "manual"
) => {
  const moving = from.providerAccountId !== to;
  const target = moving ? eligibleTarget(from, to, explicit) : undefined;
  const [, , rows] = await database.batch([
    database
      .update(bindings)
      .set({
        ...mainChanges(from),
        providerAccountId: moving ? to : undefined,
        version: from.version + 1,
        lastMoveId: moveId,
        compactionPending: null,
        compactionHash: null,
        boundAt: moving ? sql`max(${bindings.boundAt}, ${at})` : undefined,
        lastSeenAt: sql`max(${bindings.lastSeenAt}, ${from.lastSeenAt}, ${at})`,
      })
      .where(and(matches(from), target)),
    // The read-back and history must see exactly the CAS winner, even when
    // another writer is waiting. A same-account fence has no move to record.
    database.run(sql`
      insert into binding_moves (id, binding_id, api_key_id, provider,
        from_account_id, to_account_id, cause, at, context_tokens)
      select ${moveId}, id, api_key_id, provider, ${from.providerAccountId}, provider_account_id,
        ${cause}, ${at}, context_tokens from conversation_bindings
      where id = ${from.id} and last_move_id = ${moveId} and provider_account_id <> ${from.providerAccountId}
      on conflict (id) do nothing`),
    bindingQuery(database, from.id),
  ]);
  return rows[0] ?? null;
};

export const writeBindingTouches = async (
  database: Database,
  rows: BindingTouch[]
) => {
  const queries = rows.map((row) =>
    database
      .update(bindings)
      .set({
        lastSeenAt: sql`max(${bindings.lastSeenAt}, ${row.lastSeenAt})`,
        ...mainChanges(row.main),
      })
      .where(matches(row))
      .returning()
  );
  const [first, ...rest] = queries;
  if (!first) return [];
  return database.batch([first, ...rest]);
};

export const pruneBindings = async (database: Database, before: number) => {
  await database.batch([
    database.delete(bindings).where(lt(bindings.lastSeenAt, before)),
    database.delete(bindingMoves).where(lt(bindingMoves.at, before)),
  ]);
};
