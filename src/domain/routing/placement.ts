import type { Database } from "../../db";
import { limitAppliesToModel } from "../../providers/account-tracking/limit-scope";
import { quotaWindows, WEEK_SECONDS } from "../providers/account-limits";
import type { AccountQuota } from "../providers/provider-account-tracking";
import type { CodexModelAccess } from "./codex";

const HOUR = 3_600_000;
export const RECHECK_MS = 10_000;

const placementTier = (
  maxUsed: number,
  shortUsed: number,
  exhausted: boolean
) => {
  if (exhausted) return "exhausted";
  if (maxUsed < 90) return "a";
  return shortUsed < 90 && maxUsed < 98 ? "b" : "c";
};

export const quotaView = (
  snapshot: AccountQuota | null,
  model: string,
  now: number,
  restUntil: number | null = null
) => {
  const meters = quotaWindows(snapshot, now - RECHECK_MS);
  const windows = (meters ?? []).filter(({ scope }) =>
    limitAppliesToModel(scope, model)
  );
  let recoveryAt = restUntil !== null && restUntil > now ? restUntil : null;
  let unknown = !windows.length;
  let maxUsed = 0;
  let shortUsed = 0;
  const weeks = [];
  const shortHours = [];
  for (const window of windows) {
    const { spanSeconds } = window;
    if (window.resetsAt !== null && window.resetsAt <= now) {
      window.usedPercent = 0;
      window.resetsAt = null;
    }
    const { usedPercent, resetsAt } = window;
    const weekly = spanSeconds !== null && spanSeconds >= WEEK_SECONDS;
    maxUsed = Math.max(maxUsed, usedPercent ?? 0);
    if (!weekly) shortUsed = Math.max(shortUsed, usedPercent ?? 0);
    if (usedPercent === 100 && resetsAt !== null) {
      recoveryAt = Math.max(recoveryAt ?? 0, resetsAt);
    }
    // Project the end of an unstarted window for ordering only. It isn't
    // evidence for a recovery time or an active block.
    const reset =
      resetsAt ??
      (usedPercent === 0 && spanSeconds ? now + spanSeconds * 1000 : null);
    if (usedPercent === null || spanSeconds === null || reset === null) {
      unknown = true;
      continue;
    }
    const hour = Math.floor(reset / HOUR);
    if (weekly) weeks.push({ usedPercent, hour });
    else shortHours.push(hour);
  }
  weeks.sort((a, b) => b.usedPercent - a.usedPercent || a.hour - b.hour);
  const exhausted = recoveryAt !== null || maxUsed === 100;
  return {
    windows,
    tier: placementTier(maxUsed, shortUsed, exhausted),
    exhausted,
    recoveryAt,
    unknown,
    noSnapshot: meters === null,
    maxUsed,
    weeklyHours: weeks.map(({ hour }) => hour),
    shortHours: shortHours.sort((a, b) => a - b),
  } as const;
};

export type PlacementCandidate = {
  id: string;
  quota: ReturnType<typeof quotaView>;
  access?: CodexModelAccess;
};

const BURST_MS = 2 * 60_000;
const EXPLORE_MS = 30 * 60_000;

// One instance per process and database. Reserve synchronously before binding
// I/O; commit only the winning create, release on failure or cancellation.
export class PlacementBurst {
  private readonly placements = new Map<
    string,
    {
      id: string;
      at: number;
      explore: boolean;
      model: string;
      expiresAt: number;
    }
  >();

  snapshot(now: number, model = "") {
    const counts = new Map<string, number>();
    const explored = new Set<string>();
    const tried = new Set<string>();
    for (const entry of this.placements.values()) {
      const { id, at, explore } = entry;
      if (entry.expiresAt <= now) continue;
      if (at + BURST_MS > now) counts.set(id, (counts.get(id) ?? 0) + 1);
      if (explore) explored.add(id);
      if (entry.model === model) tried.add(id);
    }
    return { counts, explored, tried };
  }

  reserve(
    bindingId: string,
    candidate: PlacementCandidate,
    now: number,
    model = ""
  ) {
    let explore = candidate.quota.noSnapshot;
    for (const [key, entry] of this.placements) {
      if (entry.expiresAt <= now) {
        this.placements.delete(key);
      } else if (entry.id === candidate.id && entry.explore) {
        explore = false;
      }
    }
    if (this.placements.has(bindingId)) return null;
    const entry = {
      id: candidate.id,
      at: now,
      explore,
      model: model.length <= 200 ? model : "",
      expiresAt: now + (explore ? EXPLORE_MS : BURST_MS),
    };
    this.placements.set(bindingId, entry);
    let committed = false;
    return {
      commit: () => {
        committed = true;
      },
      release: () => {
        if (!committed && this.placements.get(bindingId) === entry)
          this.placements.delete(bindingId);
      },
    };
  }
}

const bursts = new WeakMap<Database, PlacementBurst>();
export const placementBurstFor = (database: Database) => {
  let burst = bursts.get(database);
  if (!burst) {
    burst = new PlacementBurst();
    bursts.set(database, burst);
  }
  return burst;
};

const compareHours = (a: number[], b: number[], count: number) => {
  for (const [index, hour] of a.entries()) {
    const other = b[index];
    if (index >= count || other === undefined) break;
    if (hour !== other) return hour - other;
  }
  return 0;
};

// Pass the same burst snapshot for estimates and real placements; pass null
// for provisional choices that must agree across processes during an outage.
export const smartOrder = <T extends PlacementCandidate>(
  eligible: readonly T[],
  options: {
    preferredId: string | null;
    fresh: boolean;
    burst: ReturnType<PlacementBurst["snapshot"]> | null;
  }
): T[] => {
  const { preferredId, fresh, burst } = options;
  const available = eligible.filter(
    ({ quota, access }) => !quota.exhausted && access !== "denied"
  );
  const learn = fresh && burst !== null;
  const cold = learn && !available.some(({ access }) => access === "supported");
  const rank = (candidate: T) => {
    const { id, quota, access } = candidate;
    const recent = burst?.counts.get(id) ?? 0;
    const preferred = id === preferredId;
    const explore = learn && quota.noSnapshot && !burst.explored.has(id);
    // Another model's traffic cannot establish access to a staged model.
    const firstTry =
      cold && access === "unknown" && preferred && !burst.tried.has(id);
    const priority = firstTry || (learn && access === "supported");
    return { candidate, recent, preferred, priority, explore, quota, id };
  };
  type Ranked = ReturnType<typeof rank>;
  const compareRank = (a: Ranked, b: Ranked) =>
    // Spare quota on an unproven seat may not be usable for this model.
    Number(b.priority) - Number(a.priority) ||
    a.quota.tier.localeCompare(b.quota.tier) ||
    Number(b.explore) - Number(a.explore) ||
    Number(a.quota.unknown) - Number(b.quota.unknown) ||
    (a.quota.tier === "c" ? a.quota.maxUsed - b.quota.maxUsed : 0);
  const groups: Ranked[][] = [];
  for (const seat of available.map(rank).sort(compareRank)) {
    const group = groups.at(-1);
    if (group?.[0] && compareRank(group[0], seat) === 0) group.push(seat);
    else groups.push([seat]);
  }
  return groups
    .flatMap((group) => {
      if (group.length === 1) return group;
      // Skipping missing windows pairwise can create cycles. Every tied seat
      // must compare the same weekly and short positions.
      const weeks = Math.min(
        ...group.map(({ quota }) => quota.weeklyHours.length)
      );
      const shorts = Math.min(
        ...group.map(({ quota }) => quota.shortHours.length)
      );
      return group.sort(
        (a, b) =>
          compareHours(a.quota.weeklyHours, b.quota.weeklyHours, weeks) ||
          compareHours(a.quota.shortHours, b.quota.shortHours, shorts) ||
          a.recent - b.recent ||
          Number(b.preferred) - Number(a.preferred) ||
          a.id.localeCompare(b.id)
      );
    })
    .map(({ candidate }) => candidate);
};
