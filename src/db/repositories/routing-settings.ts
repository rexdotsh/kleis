import type { Database } from "../index";
import {
  createLookupCache,
  invalidateLookupCaches,
  lookupCacheGeneration,
} from "../lookup-cache";
import { routingSettings, type Provider } from "../schema";

type Row = typeof routingSettings.$inferSelect;

const settingsFor = (provider: Provider, rows: Row[]) => {
  const row = rows.find((entry) => entry.provider === provider);
  return {
    pooling: row?.pooling ?? true,
    forcePrimary: row?.forcePrimary ?? false,
    failover: provider === "claude" && (row?.failover ?? true),
  };
};

export type RoutingSettings = ReturnType<typeof settingsFor>;

export const routingSettingsQuery = (database: Database) =>
  database.select().from(routingSettings);

export const resolveRoutingSettings = (rows: Row[]) => ({
  codex: settingsFor("codex", rows),
  claude: settingsFor("claude", rows),
});

const cache = createLookupCache<Record<Provider, RoutingSettings>>(30_000);
const fallback = new WeakMap<
  Database,
  {
    settings: Record<Provider, RoutingSettings>;
    retryAt: number;
  }
>();

export const readRoutingSettings = (database: Database) =>
  cache.get(database, "all", async () => {
    const generation = lookupCacheGeneration();
    const settings = resolveRoutingSettings(
      await routingSettingsQuery(database)
    );
    if (generation === lookupCacheGeneration())
      fallback.set(database, { settings, retryAt: 0 });
    return settings;
  });

// Only routing can use a stale snapshot. Admin reads must surface reload errors.
export const getRoutingSettings = async (database: Database) => {
  const saved = fallback.get(database);
  if (saved && saved.retryAt > Date.now()) return saved.settings;
  try {
    return await readRoutingSettings(database);
  } catch {
    const latest = fallback.get(database);
    if (latest && latest !== saved) return latest.settings;
    const settings = saved?.settings ?? resolveRoutingSettings([]);
    fallback.set(database, { settings, retryAt: Date.now() + 2_000 });
    return settings;
  }
};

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
  const settings =
    fallback.get(database)?.settings ?? resolveRoutingSettings([]);
  const saved = settingsFor(provider, [row]);
  fallback.set(database, {
    settings: { ...settings, [provider]: saved },
    retryAt: 0,
  });
  return saved;
};
