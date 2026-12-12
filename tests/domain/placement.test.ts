import { expect, test } from "bun:test";

import {
  PlacementBurst,
  type PlacementCandidate,
  quotaView,
  smartOrder,
} from "../../src/domain/routing/placement";
import {
  mergeClaudeLiveLimits,
  mergeCodexLiveLimits,
  type ClaudeLiveLimits,
} from "../../src/providers/account-tracking/live-limits";

const now = Date.UTC(2026, 0, 1);
const hour = 3_600_000;
const at = (hours: number) => now + hours * hour;
const meter = (utilization: number | null, hours: number) => ({
  utilization,
  resetsAt: new Date(at(hours)).toISOString(),
});
const observed = {
  fetchedAt: now,
  source: "traffic",
  error: null,
  errorStatus: null,
} as const;
const claude = (windows: ClaudeLiveLimits["windows"]) => ({
  ...observed,
  data: {
    provider: "claude" as const,
    subscription: mergeClaudeLiveLimits(undefined, {
      provider: "claude",
      windows,
    }),
  },
});
const seat = (id: string, windows: ClaudeLiveLimits["windows"]) => ({
  id,
  quota: quotaView(claude(windows), "claude-opus-5", now),
});
const order = (
  seats: PlacementCandidate[],
  burst?: PlacementBurst,
  time = now,
  fresh = true
) =>
  smartOrder(seats, {
    preferredId: "primary",
    fresh,
    burst: burst?.snapshot(time) ?? null,
  }).map(({ id }) => id);

test("only applicable exhausted windows delay recovery, up to the last reset or rest", () => {
  const snapshot = claude({
    five_hour: meter(100, 1),
    seven_day: meter(99, 100),
    seven_day_opus: meter(100, 3),
    seven_day_overage_included: meter(100, 5),
    seven_day_cowork: meter(100, 120),
  });
  snapshot.data.subscription.limits.push({
    kind: "weekly_scoped",
    modelId: "claude-opus-5",
    modelDisplayName: "Opus",
    percent: 100,
    resetsAt: meter(100, 4).resetsAt,
  });
  for (const [model, hours] of [
    ["claude-opus-5-1", 4],
    ["claude-opus-4", 3],
    ["claude-fable-5", 5],
    ["claude-sonnet-5", 1],
  ] as const) {
    expect(quotaView(snapshot, model, now).recoveryAt).toBe(at(hours));
  }
  const rested = quotaView(snapshot, "claude-sonnet-5", at(1), at(2));
  expect(rested.recoveryAt).toBe(at(2));
  expect(order([{ id: "rested", quota: rested }])).toEqual([]);
  expect(quotaView(snapshot, "claude-sonnet-5", at(2), at(2)).exhausted).toBe(
    false
  );
  expect(quotaView(snapshot, "claude-opus-5", now, at(1)).recoveryAt).toBe(
    at(4)
  );
});

test("Codex uses the reported spans even when primary is weekly and a named family is full", () => {
  const status = mergeCodexLiveLimits(
    undefined,
    {
      provider: "codex",
      credits: null,
      planType: null,
      primaryWindow: {
        usedPercent: 93,
        windowSeconds: 604800,
        resetAt: at(6) / 1000,
      },
      secondaryWindow: { usedPercent: 0, windowSeconds: 7200, resetAt: null },
    },
    now
  );
  status.additionalRateLimits.push({
    limitName: "gpt-test",
    primaryWindow: {
      usedPercent: 100,
      windowSeconds: 7200,
      resetAt: at(2) / 1000,
      resetAfterSeconds: null,
    },
  });
  const quota = quotaView(
    { ...observed, data: { provider: "codex", status } },
    "gpt-test",
    now
  );
  expect(
    order([
      seat("hot", { five_hour: meter(90, 1) }),
      seat("later", { seven_day: meter(90, 6), five_hour: meter(30, 3) }),
      { id: "two-hour", quota },
    ])
  ).toEqual(["two-hour", "later", "hot"]);
});

test("healthy before weekly pressure, then least used near exhaustion; full seats drop out", () => {
  expect(
    order([
      seat("primary", { seven_day: meter(100, 1) }),
      seat("weekly", { seven_day: meter(90, 6) }),
      seat("short", { five_hour: meter(90, 3) }),
      seat("critical", { seven_day: meter(98, 1) }),
      seat("healthy", { seven_day: meter(89, 80) }),
      seat("elapsed", { five_hour: meter(100, 0) }),
    ])
  ).toEqual(["elapsed", "healthy", "weekly", "short", "critical"]);
});

test("the busiest applicable week decides first; later weeks and then short hours break ties", () => {
  const weeks = (id: string, busy: number, other: number, short: number) =>
    seat(id, {
      seven_day: meter(20, other),
      seven_day_opus: meter(65, busy),
      five_hour: meter(30, short),
    });
  expect(
    order([
      weeks("primary", 10, 1, 1),
      weeks("a", 8.9, 6, 4),
      weeks("b", 8, 7, 1),
      weeks("c", 8.5, 6, 3),
    ])
  ).toEqual(["c", "a", "b", "primary"]);
});

test("uneven weekly coverage leaves shared short resets to break the tie", () => {
  const seven_day = meter(70, 12);
  const early = seat("early", {
    seven_day,
    seven_day_opus: meter(20, 40),
    five_hour: meter(20, 1),
  });
  const middle = seat("middle", { seven_day, five_hour: meter(20, 2) });
  const late = seat("primary", {
    seven_day,
    seven_day_opus: meter(20, 8),
    five_hour: meter(20, 3),
  });
  expect(order([late, early, middle])).toEqual(["early", "middle", "primary"]);
});

test("an absent week is skipped; a missing reading waits behind complete snapshots", () => {
  const seats = [
    seat("primary", { five_hour: meter(30, 1), seven_day: meter(null, 2) }),
    seat("short", { five_hour: meter(40, 4) }),
  ];
  expect(order(seats, new PlacementBurst())[0]).toBe("short");
});

test("a full meter without a reset blocks placement but cannot justify a long wait", () => {
  const full = seat("primary", {
    five_hour: { utilization: 100 },
    seven_day: meter(90, 120),
  });
  expect(order([full])).toEqual([]);
  expect(full.quota.recoveryAt).toBeNull();
});

test("a dry run consumes nothing, an in-flight exploration can roll back and a win lasts 30 minutes", () => {
  const burst = new PlacementBurst();
  const unseen = { id: "new", quota: quotaView(null, "claude-opus-5", now) };
  const seats = [seat("primary", { five_hour: meter(20, 2) }), unseen];
  const pick = (time = now) => order(seats, burst, time)[0];
  expect(order(seats, burst, now, false)[0]).toBe("primary");
  expect(pick()).toBe("new");
  expect(pick()).toBe("new");
  const pending = burst.reserve("first", unseen, now);
  expect(pick()).toBe("primary");
  pending?.release();
  expect(pick()).toBe("new");
  burst.reserve("first", unseen, now)?.commit();
  pending?.release();
  expect(pick(at(0.4))).toBe("primary");
  expect(pick(at(0.5))).toBe("new");
});

test("concurrent creates spread equal reset hours, counting a conversation once and ignoring bursts in an outage", () => {
  const burst = new PlacementBurst();
  const a = seat("primary", { five_hour: meter(10, 1.8) });
  const b = seat("second", { five_hour: meter(10, 1.1) });
  const pick = (time = now) => order([a, b], burst, time)[0];
  expect(pick()).toBe("primary");
  const first = burst.reserve("first", a, now);
  expect(pick()).toBe("second");
  expect(order([a, b])[0]).toBe("primary");
  const second = burst.reserve("second", b, now);
  first?.commit();
  first?.release();
  burst.reserve("first", a, now)?.commit();
  expect(pick()).toBe("primary");
  second?.release();
  expect(pick()).toBe("second");
  expect(pick(now + 120_000)).toBe("primary");
});

test("fresh Codex prefers proven access and starts cold on primary; unknown seats remain available", () => {
  const primary = {
    ...seat("primary", { five_hour: meter(50, 4) }),
    access: "unknown" as const,
  };
  const other = {
    id: "new",
    quota: quotaView(null, "gpt-test", now),
    access: "unknown" as const,
  };
  const burst = new PlacementBurst();
  expect(order([other, primary], burst)).toEqual(["primary", "new"]);
  burst.reserve("one", primary, now)?.commit();
  expect(order([other, primary], burst)).toEqual(["new", "primary"]);
  expect(order([other, { ...primary, access: "supported" }], burst)).toEqual([
    "primary",
    "new",
  ]);
  expect(order([other, { ...primary, access: "denied" }], burst)).toEqual([
    "new",
  ]);
  const proven = { ...other, access: "supported" as const };
  expect(order([primary, proven], burst)).toEqual(["new", "primary"]);
  expect(order([primary, proven])).toEqual(["primary", "new"]);
});
