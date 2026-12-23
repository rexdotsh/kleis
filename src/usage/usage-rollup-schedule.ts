import type { Database } from "../db";
import { repairQuarterHours } from "../db/repositories/usage-rollups";
import { errorLogFields, logInfo, logWarn } from "../utils/log";

const FIRST_REPAIR_DELAY_MS = 60_000;
const REPAIR_INTERVAL_MS = 5 * 60_000;

// Keeps repairing because a server from an older version can write usage at any
// time: while it drains after a deploy, or after a rollback. Finding nothing to
// repair costs one lookup. The returned stop waits for the day being repaired.
export const scheduleUsageRollups = (
  database: Database
): (() => Promise<void>) => {
  const controller = new AbortController();
  let running: Promise<void> | null = null;
  const repair = (): void => {
    running ??= repairQuarterHours(database, controller.signal)
      .then(({ days }) => {
        if (days > 0) {
          logInfo("usage_rollup_repaired", { days });
        }
      })
      .catch((error: unknown) => {
        logWarn("usage_rollup_failed", errorLogFields(error));
      })
      .finally(() => {
        running = null;
      });
  };
  const firstRepair = setTimeout(repair, FIRST_REPAIR_DELAY_MS);
  firstRepair.unref();
  const repairs = setInterval(repair, REPAIR_INTERVAL_MS);
  repairs.unref();

  return async () => {
    controller.abort();
    clearTimeout(firstRepair);
    clearInterval(repairs);
    await running;
  };
};
