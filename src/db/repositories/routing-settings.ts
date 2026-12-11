import type { Database } from "../index";
import { createLookupCache, invalidateLookupCaches } from "../lookup-cache";
import { routingSettings, type Provider } from "../schema";

type Row = typeof routingSettings.$inferSelect;

const settingsFor = (row?: Row) => ({
  pooling: row?.pooling ?? true,
  forcePrimary: row?.forcePrimary ?? false,
  failover: row?.failover ?? false,
});

export type RoutingSettings = ReturnType<typeof settingsFor>;

export const routingSettingsQuery = (database: Database) =>
  database.select().from(routingSettings);

export const resolveRoutingSettings = (rows: Row[]) => ({
  codex: settingsFor(rows.find((row) => row.provider === "codex")),
  claude: settingsFor(rows.find((row) => row.provider === "claude")),
});

const cache = createLookupCache<Record<Provider, RoutingSettings>>(30_000);

export const getRoutingSettings = (database: Database) =>
  cache.get(database, "all", async () =>
    resolveRoutingSettings(await routingSettingsQuery(database))
  );

export const patchRoutingSettings = async (
  database: Database,
  provider: Provider,
  patch: Partial<RoutingSettings>
) => {
  const changes = { ...patch, updatedAt: Date.now() };
  const [row] = await database
    .insert(routingSettings)
    .values({ provider, ...changes })
    .onConflictDoUpdate({ target: routingSettings.provider, set: changes })
    .returning();
  invalidateLookupCaches();
  if (!row) throw new Error("Routing settings were not saved");
  return settingsFor(row);
};
