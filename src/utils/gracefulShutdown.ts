import { log } from './logger';

const fatalSignals = new Set(['uncaughtException', 'unhandledRejection']);

/**
 * Returns a signal handler that drains workers once, then closes each resource.
 * The exit code is nonzero after a worker failure, a cleanup error or any fatal event, even one raised mid-drain.
 */
export function gracefulShutdown(
  stopWorkers: () => Promise<boolean>,
  close: (() => Promise<void>)[],
  exit = (code: number): void => process.exit(code)
) {
  let failed = false;
  let running: Promise<void> | undefined;
  return (signal: string) => {
    if (fatalSignals.has(signal)) failed = true;
    running ??= (async () => {
      log.info(`📴 Received ${signal}. Starting graceful shutdown...`);
      try {
        if (!(await stopWorkers())) failed = true;
        for (const step of close) {
          try {
            await step();
          } catch (error) {
            log.error('❌ Could not close a resource during shutdown:', error);
            failed = true;
          }
        }
        log.info('✅ Graceful shutdown completed');
      } catch (error) {
        log.error('❌ Error during graceful shutdown:', error);
        failed = true;
      }
      exit(failed ? 1 : 0);
    })();
    return running;
  };
}
