import type { Database } from "../db";
import { recomputeQuarterHours } from "../db/repositories/usage-rollups";
import { errorLogFields, logInfo, logWarn } from "../utils/log";

// Longer than a replaced server can keep draining (DRAIN_TIMEOUT_MS), so an
// older version has written its last usage before the recompute.
const RECOMPUTE_DELAY_MS = 20 * 60 * 1000;

// The returned stop waits for the day being recomputed.
export const scheduleUsageRollups = (
  database: Database
): (() => Promise<void>) => {
  const controller = new AbortController();
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout>;

  const recompute = async (): Promise<void> => {
    try {
      const result = await recomputeQuarterHours(
        database,
        Date.now(),
        controller.signal
      );
      logInfo("usage_rollup_recomputed", result);
    } catch (error) {
      logWarn("usage_rollup_failed", errorLogFields(error));
      schedule();
    }
  };
  const schedule = (): void => {
    if (controller.signal.aborted) {
      return;
    }
    timer = setTimeout(() => {
      running = recompute();
    }, RECOMPUTE_DELAY_MS);
    timer.unref();
  };
  schedule();

  return async () => {
    controller.abort();
    clearTimeout(timer);
    await running;
  };
};
