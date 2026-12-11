import {
  and,
  desc,
  eq,
  getTableColumns,
  gt,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import {
  apiKeys,
  providerAccounts,
  providers,
  requestUsageBuckets,
  type Provider,
} from "../schema";
import type { Database } from "../index";
import { createLookupCache, invalidateLookupCaches } from "../lookup-cache";
import { MissingPinnedAccountError } from "./provider-accounts";

type ScopeList = string[] | null;
type ProviderScopeList = Provider[] | null;

const isProvider = (value: string): value is Provider =>
  providers.some((provider) => provider === value);

export type ApiKeyRecord = {
  id: string;
  key: string;
  modelsDiscoveryToken: string | null;
  label: string | null;
  providerScopes: ProviderScopeList;
  modelScopes: ScopeList;
  accountScopes: ScopeList;
  expiresAt: number | null;
  revokedAt: number | null;
  createdAt: number;
};

export type CreateApiKeyInput = {
  label?: string | null;
  providerScopes?: Provider[] | null;
  modelScopes?: string[] | null;
  accountScopes?: string[] | null;
  expiresAt?: number | null;
};

export type UpdateApiKeyInput = Required<CreateApiKeyInput> & {
  expected?: ApiKeyRecord;
};

const parseJsonStringList = (value: string | null): string[] => {
  if (!value) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) {
    return [];
  }

  return parsed.filter((item): item is string => typeof item === "string");
};

const parseScopeList = (value: string | null): ScopeList => {
  const scopes = parseJsonStringList(value);
  return scopes.length ? scopes : null;
};

const parseProviderScopeList = (value: string | null): ProviderScopeList => {
  const scopes = parseJsonStringList(value).filter(isProvider);
  return scopes.length ? scopes : null;
};

const serializeScopeList = (
  scopes: readonly string[] | null | undefined
): string | null => {
  if (!scopes?.length) {
    return null;
  }

  const normalized = new Set<string>();
  for (const scope of scopes) {
    const value = scope.trim();
    if (value) {
      normalized.add(value);
    }
  }

  return normalized.size ? JSON.stringify(Array.from(normalized)) : null;
};

const toRecord = (row: typeof apiKeys.$inferSelect): ApiKeyRecord => ({
  id: row.id,
  key: row.key,
  modelsDiscoveryToken: row.modelsDiscoveryToken,
  label: row.label,
  providerScopes: parseProviderScopeList(row.providerScopeJson),
  modelScopes: parseScopeList(row.modelScopeJson),
  accountScopes: parseScopeList(row.accountScopeJson),
  expiresAt: row.expiresAt,
  revokedAt: row.revokedAt,
  createdAt: row.createdAt,
});

export const listApiKeys = async (
  database: Database
): Promise<ApiKeyRecord[]> => {
  const rows = await database
    .select()
    .from(apiKeys)
    .orderBy(desc(apiKeys.createdAt));
  return rows.map(toRecord);
};

export const findApiKeyById = async (
  database: Database,
  id: string
): Promise<ApiKeyRecord | null> => {
  const row = await database.query.apiKeys.findFirst({
    where: eq(apiKeys.id, id),
  });

  return row ? toRecord(row) : null;
};

const newApiKeySecret = () =>
  `kleis_${crypto.randomUUID().replaceAll("-", "")}`;

const newApiKeyRow = (
  input: CreateApiKeyInput,
  now: number
): typeof apiKeys.$inferSelect => ({
  id: crypto.randomUUID(),
  key: newApiKeySecret(),
  modelsDiscoveryToken: `kmd_${crypto.randomUUID().replaceAll("-", "")}`,
  label: input.label?.trim() || null,
  providerScopeJson: serializeScopeList(input.providerScopes),
  modelScopeJson: serializeScopeList(input.modelScopes),
  accountScopeJson: serializeScopeList(input.accountScopes),
  expiresAt: input.expiresAt ?? null,
  revokedAt: null,
  createdAt: now,
});

// An account can disappear between admin validation and the key write.
const pinsExist = (scopes: string | null | typeof apiKeys.accountScopeJson) =>
  sql`not exists (
    select 1 from json_each(${scopes}) as pin
    where not exists (select 1 from ${providerAccounts} where id = pin.value)
  )`;

export const createApiKey = async (
  database: Database,
  input: CreateApiKeyInput,
  now: number
): Promise<ApiKeyRecord> => {
  const row = newApiKeyRow(input, now);
  // INSERT ... SELECT uses the table's column order.
  const columns = Object.keys(getTableColumns(apiKeys)) as (keyof typeof row)[];
  const values = sql.join(
    columns.map((column) => sql`${row[column]}`),
    sql`, `
  );
  const result = await database
    .insert(apiKeys)
    .select(sql`select ${values} where ${pinsExist(row.accountScopeJson)}`);
  if (!result.rowsAffected) {
    throw new MissingPinnedAccountError();
  }
  invalidateLookupCaches();
  return toRecord(row);
};

export const rotateApiKey = async (
  database: Database,
  id: string
): Promise<ApiKeyRecord | null> => {
  const [row] = await database
    .update(apiKeys)
    .set({ key: newApiKeySecret() })
    .where(
      and(
        eq(apiKeys.id, id),
        isNull(apiKeys.revokedAt),
        pinsExist(apiKeys.accountScopeJson)
      )
    )
    .returning();
  invalidateLookupCaches();

  return row ? toRecord(row) : null;
};

export const revokeApiKey = async (
  database: Database,
  id: string,
  now: number
): Promise<boolean> => {
  const result = await database
    .update(apiKeys)
    .set({ revokedAt: now })
    .where(and(eq(apiKeys.id, id), isNull(apiKeys.revokedAt)));
  invalidateLookupCaches();

  return result.rowsAffected > 0;
};

export const updateApiKey = async (
  database: Database,
  id: string,
  input: UpdateApiKeyInput
): Promise<ApiKeyRecord | null> => {
  const { expected } = input;
  const accountScopeJson = serializeScopeList(input.accountScopes);
  const [row] = await database
    .update(apiKeys)
    .set({
      label: input.label,
      providerScopeJson: serializeScopeList(input.providerScopes),
      modelScopeJson: serializeScopeList(input.modelScopes),
      accountScopeJson,
      expiresAt: input.expiresAt,
    })
    .where(
      and(
        eq(apiKeys.id, id),
        pinsExist(accountScopeJson),
        // PATCH fills omitted fields from the same snapshot it validates.
        expected &&
          sql`
          ${apiKeys.label} is ${expected.label}
          and ${apiKeys.providerScopeJson} is ${serializeScopeList(expected.providerScopes)}
          and ${apiKeys.modelScopeJson} is ${serializeScopeList(expected.modelScopes)}
          and ${apiKeys.accountScopeJson} is ${serializeScopeList(expected.accountScopes)}
          and ${apiKeys.expiresAt} is ${expected.expiresAt}
        `
      )
    )
    .returning();
  invalidateLookupCaches();

  return row ? toRecord(row) : null;
};

type DeleteRevokedApiKeyResult = "deleted" | "not_found" | "not_revoked";

export const deleteRevokedApiKey = async (
  database: Database,
  id: string
): Promise<DeleteRevokedApiKeyResult> => {
  const result = await database.transaction(async (tx) => {
    const key = await tx.query.apiKeys.findFirst({
      columns: {
        id: true,
        revokedAt: true,
      },
      where: eq(apiKeys.id, id),
    });

    if (!key) {
      return "not_found";
    }

    if (key.revokedAt === null) {
      return "not_revoked";
    }

    await tx
      .delete(requestUsageBuckets)
      .where(eq(requestUsageBuckets.apiKeyId, id));
    await tx.delete(apiKeys).where(eq(apiKeys.id, id));

    return "deleted" as const;
  });
  invalidateLookupCaches();
  return result;
};

const API_KEY_CACHE_TTL_MS = 30_000;
const apiKeyByValueCache = createLookupCache<ApiKeyRecord | null>(
  API_KEY_CACHE_TTL_MS
);

const isActiveAt = (record: ApiKeyRecord, now: number): boolean =>
  record.revokedAt === null &&
  (record.expiresAt === null || record.expiresAt > now);

export const findActiveApiKeyByValue = async (
  database: Database,
  keyValue: string,
  now: number
): Promise<ApiKeyRecord | null> => {
  const record = await apiKeyByValueCache.get(database, keyValue, () =>
    findActiveApiKey(database, eq(apiKeys.key, keyValue), now)
  );
  return record && isActiveAt(record, now) ? record : null;
};

const findActiveApiKey = async (
  database: Database,
  predicate: SQL,
  now: number
): Promise<ApiKeyRecord | null> => {
  const row = await database.query.apiKeys.findFirst({
    where: and(
      predicate,
      isNull(apiKeys.revokedAt),
      pinsExist(apiKeys.accountScopeJson),
      or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, now))
    ),
  });

  return row ? toRecord(row) : null;
};

export const findActiveApiKeyByModelsDiscoveryToken = (
  database: Database,
  modelsDiscoveryToken: string,
  now: number
): Promise<ApiKeyRecord | null> =>
  findActiveApiKey(
    database,
    eq(apiKeys.modelsDiscoveryToken, modelsDiscoveryToken),
    now
  );
