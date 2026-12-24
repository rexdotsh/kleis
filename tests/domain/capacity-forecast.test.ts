import { expect, test } from "bun:test";
import {
  forecastCapacity,
  type Reading,
} from "../../src/domain/providers/capacity-forecast";

const HOUR = 3_600_000;
const reading = (at: number, used: number, reset?: number): Reading => ({
  at: at * HOUR,
  used,
  reset: reset === undefined ? null : reset * HOUR,
});
const forecast = (...accounts: Reading[][]) =>
  forecastCapacity(
    new Map(accounts.map((readings, index) => [String(index), readings])),
    0,
    -72 * HOUR,
    192 * HOUR
  );

test("a new account joins at its first reading without truncating earlier history", () => {
  const pool = forecast(
    [reading(-72, 10), reading(-2, 50), reading(0, 60)],
    [reading(0, 20)]
  );
  expect(pool.history[0]).toEqual({ at: -72 * HOUR, remaining: 90 });
  expect(pool.history).toContainEqual({ at: -2 * HOUR, remaining: 50 });
  expect(pool.history.at(-1)).toEqual({ at: 0, remaining: 120 });
});

test("burn counts usage on both sides of a reset and only the part inside the last three hours", () => {
  const pool = forecast([
    reading(-4, 78, -1),
    reading(-2, 90, -1),
    reading(0, 9, 167),
  ]);
  expect(pool.burn).toBe(5);
  expect(
    pool.history
      .filter((point) => point.at === -HOUR)
      .map((point) => point.remaining)
  ).toEqual([10, 100]);
});

test("burn shifts off empty accounts and refills only the account due, even after the pool runs dry", () => {
  const pool = forecast(
    [reading(-3, 65, 2), reading(0, 95, 2)],
    [reading(-3, 40, 20), reading(0, 40, 20)]
  );
  expect(pool.remaining).toBe(65);
  expect(pool.emptyAt).toBe(16.5 * HOUR);
  expect(
    pool.projection
      .filter((point) => point.at === 20 * HOUR)
      .map((point) => point.remaining)
  ).toEqual([0, 100]);
  expect(pool.projection).toContainEqual({ at: 170 * HOUR, remaining: 100 });
});

test("a refill can keep the pool above zero for the entire horizon", () => {
  const pool = forecast([reading(-3, 93.5, 6), reading(0, 95, 6)]);
  expect(pool.emptyAt).toBeNull();
  expect(pool.projection.at(-1)?.remaining).toBe(91);
});

test("distinguishes missing history from observed zero burn and rolls an expired limit forward", () => {
  const stale = forecast([reading(-5, 98, -1)]);
  expect(stale.remaining).toBe(100);
  expect(stale.burn).toBeNull();
  expect(stale.stale).toBe(true);
  expect(forecast([reading(0, 45)]).stale).toBe(false);
  expect(stale.projection).toBeEmpty();
  expect(forecast([reading(-1, 45), reading(-0.95, 46)]).burn).toBeNull();
  expect(forecast([reading(-3, 98), reading(0, 98)]).burn).toBe(0);
});
