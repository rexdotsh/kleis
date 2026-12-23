import { errorLogFields, logError, logInfo, logWarn } from "../utils/log";

// Longer than Caddy's 2s health-check interval.
const DRAIN_GRACE_MS = 6000;
const DRAIN_TIMEOUT_MS = 14 * 60 * 1000;
// Time the exit hooks have even after a full drain. With the defaults the
// process exits 6s before Docker kills it (stop_grace_period in
// docker-compose.deploy.yml).
const EXIT_HOOKS_MIN_MS = 45_000;
const EXIT_FLUSH_DELAY_MS = 3000;
const DRAIN_POLL_MS = 100;

type StoppableServer = Pick<Bun.Server<unknown>, "stop" | "pendingRequests">;
type DrainOutcome = "drained" | "timed_out";

const readDurationMs = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

export const createGracefulShutdown = () => {
  let draining: Promise<DrainOutcome> | null = null;
  let server: StoppableServer | null = null;
  const drainStartHooks: Array<() => void> = [];
  const beforeExitHooks: Array<() => Promise<void>> = [];

  const drain = (input: {
    graceMs: number;
    timeoutMs: number;
  }): Promise<DrainOutcome> => {
    draining ??= (async () => {
      for (const hook of drainStartHooks) {
        hook();
      }
      const current = server;
      if (!current) {
        return "drained" as const;
      }
      await Bun.sleep(input.graceMs);
      const deadline = Date.now() + input.timeoutMs;
      while (current.pendingRequests > 0 && Date.now() < deadline) {
        await Bun.sleep(DRAIN_POLL_MS);
      }
      const outcome =
        current.pendingRequests > 0
          ? ("timed_out" as const)
          : ("drained" as const);
      // Force-closing cancels the streams still open, so they are recorded
      // before the exit hooks flush usage. A graceful stop() first would keep
      // Bun 1.3 from cancelling them.
      await current.stop(true);
      return outcome;
    })();
    return draining;
  };

  return {
    isDraining: (): boolean => draining !== null,
    trackServer: (value: StoppableServer): void => {
      server ??= value;
    },
    drain,
    onDrainStart: (hook: () => void): void => {
      drainStartHooks.push(hook);
    },
    beforeExit: (hook: () => Promise<void>): void => {
      beforeExitHooks.push(hook);
    },
    install: (): void => {
      const stop = async () => {
        if (draining) {
          return;
        }
        const graceMs = readDurationMs("DRAIN_GRACE_MS", DRAIN_GRACE_MS);
        const timeoutMs = readDurationMs("DRAIN_TIMEOUT_MS", DRAIN_TIMEOUT_MS);
        const hooksDeadline =
          Date.now() + graceMs + timeoutMs + EXIT_HOOKS_MIN_MS;
        logInfo("server_draining", { graceMs, timeoutMs });
        const outcome = await drain({ graceMs, timeoutMs });
        const log = outcome === "drained" ? logInfo : logWarn;
        log("server_drained", { outcome });
        const hooks = Promise.all(
          beforeExitHooks.map(async (hook) => {
            await hook().catch((error: unknown) => {
              logError("server_exit_hook_failed", errorLogFields(error));
            });
          })
        );
        const finished = await Promise.race([
          hooks.then(() => true),
          Bun.sleep(hooksDeadline - Date.now()).then(() => false),
        ]);
        if (!finished) {
          logError("server_exit_hooks_timed_out");
        }
        await Bun.sleep(EXIT_FLUSH_DELAY_MS);
        process.exit(0);
      };
      process.on("SIGTERM", () => {
        stop().catch((error: unknown) => {
          logError("server_shutdown_failed", errorLogFields(error));
          process.exit(1);
        });
      });
    },
  };
};

export const gracefulShutdown = createGracefulShutdown();
