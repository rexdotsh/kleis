const HOUR = 3_600_000;
const WEEK = 168 * HOUR;
const BURN_WINDOW = 3 * HOUR;
const nextReset = (reset: number, at: number) =>
  reset + WEEK * (1 + Math.floor((at - reset) / WEEK));

export type Reading = { at: number; used: number; reset: number | null };
type Point = { at: number; remaining: number };
type Account = Point & { id: string; reset: number | null };

// Split demand equally, redistributing the share of accounts that run dry.
const drain = (accounts: Account[], total: number) => {
  let demand = total;
  accounts.sort((a, b) => a.remaining - b.remaining);
  for (const [i, account] of accounts.entries()) {
    const taken = Math.min(account.remaining, demand / (accounts.length - i));
    account.remaining -= taken;
    demand -= taken;
  }
};

const project = (
  current: Account[],
  now: number,
  until: number,
  initial: number,
  burn: number | null
) => {
  let remaining = initial;
  let emptyAt = remaining === 0 ? now : null;
  const projection: Point[] = [];
  if (burn === null) return { emptyAt, projection };
  const accounts = current.map((account) => ({ ...account }));
  let at = now;
  projection.push({ at, remaining });
  while (at < until) {
    const next = Math.min(
      until,
      ...accounts.map((account) => account.reset ?? until)
    );
    const demand = (burn * (next - at)) / HOUR;
    if (remaining > 0 && demand >= remaining) {
      const empty = at + (remaining / burn) * HOUR;
      emptyAt ??= empty;
      projection.push({ at: empty, remaining: 0 });
    }
    drain(accounts, demand);
    remaining = Math.max(0, remaining - demand);
    at = next;
    projection.push({ at, remaining });
    for (const account of accounts) {
      if (account.reset !== at) continue;
      remaining += 100 - account.remaining;
      account.remaining = 100;
      account.reset += WEEK;
      projection.push({ at, remaining });
    }
  }
  return { emptyAt, projection };
};

// Readings for each account are chronological, ending in the latest snapshot.
export const forecastCapacity = (
  series: Map<string, Reading[]>,
  now: number,
  since: number,
  until: number
) => {
  const events: { at: number; change: number; step: boolean }[] = [];
  const accounts: Account[] = [];
  let burn: number | null = null;
  for (const [id, readings] of series) {
    const first = readings[0];
    const last = readings.at(-1);
    if (!first || !last) continue;
    const account: Account = { id, at: last.at, remaining: 0, reset: null };
    accounts.push(account);
    const record = (at: number, remaining: number, step = false) => {
      const change = remaining - account.remaining;
      events.push({ at, change, step });
      account.remaining = remaining;
      return change;
    };
    const resetThrough = (at: number) => {
      if (account.reset === null || account.reset > at) return;
      record(account.reset, 100, true);
      account.reset = nextReset(account.reset, at);
    };
    const start = Math.max(first.at, now - BURN_WINDOW);
    let spent = 0;
    let previous = first.at;
    for (const reading of readings) {
      // A refill is a vertical step. Only usage after that step counts in
      // the new window, even if the first post-reset reading is already high.
      const from =
        account.reset !== null && account.reset <= reading.at
          ? account.reset
          : previous;
      resetThrough(reading.at);
      const { reset } = reading;
      const expired = reset !== null && reset <= reading.at;
      account.reset = expired ? nextReset(reset, reading.at) : reset;
      const change = record(
        reading.at,
        expired ? 100 : 100 - reading.used,
        reading === first
      );
      if (change < 0 && reading.at > start) {
        const fraction =
          from < start ? (reading.at - start) / (reading.at - from) : 1;
        spent -= change * fraction;
      }
      previous = reading.at;
    }
    resetThrough(now);
    if (last.at > start && last.at - first.at >= HOUR / 2) {
      burn = (burn ?? 0) + (spent * HOUR) / (now - start);
    }
  }
  const history: Point[] = [];
  let remaining = 0;
  events.sort((a, b) => a.at - b.at || Number(b.step) - Number(a.step));
  for (const { at, change, step } of events) {
    // An account joins the pool at its first observation, like a refill.
    const time = Math.max(since, at);
    const previous = history.at(-1);
    if (step && previous && previous.at < time)
      history.push({ at: time, remaining });
    remaining += change;
    if (previous?.at === time) history.pop();
    history.push({ at: time, remaining });
  }
  remaining = accounts.reduce((sum, account) => sum + account.remaining, 0);
  if (history.at(-1)?.at !== now) history.push({ at: now, remaining });
  return {
    accounts,
    history,
    remaining,
    burn,
    stale: accounts.every((account) => account.at <= now - BURN_WINDOW),
    ...project(accounts, now, until, remaining, burn),
  };
};
