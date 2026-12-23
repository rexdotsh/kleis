import { z } from "zod";

const USAGE_WINDOW_MIN_MS = 60_000;
const USAGE_WINDOW_MAX_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_USAGE_WINDOW_MS = 24 * 60 * 60 * 1000;

const DAILY_USAGE_DEFAULT_DAYS = 30;
const DAILY_USAGE_MAX_DAYS = 90;

export const usageDaysSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(DAILY_USAGE_MAX_DAYS)
  .default(DAILY_USAGE_DEFAULT_DAYS);

// Usage is stored in quarter hours, so days can only start on one.
export const utcOffsetMinutesSchema = z.coerce
  .number()
  .int()
  .multipleOf(15)
  .min(-12 * 60)
  .max(14 * 60)
  .default(0);

export const idListSchema = z
  .string()
  .transform((value) =>
    Array.from(
      new Set(
        value
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean)
      )
    )
  )
  .pipe(z.array(z.string().max(120)).min(1).max(50));

export const usageWindowQuerySchema = z.strictObject({
  windowMs: z.coerce
    .number()
    .int()
    .min(USAGE_WINDOW_MIN_MS)
    .max(USAGE_WINDOW_MAX_MS)
    .optional(),
});

export const resolveUsageWindow = (windowMs: number | undefined) => {
  const resolvedWindowMs = windowMs ?? DEFAULT_USAGE_WINDOW_MS;
  const now = Date.now();
  return {
    windowMs: resolvedWindowMs,
    since: now - resolvedWindowMs,
    now,
  };
};
