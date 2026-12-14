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
      } catch {
        failed = true;
        log.error('Could not stop workers');
      }

      const cleanup = Promise.allSettled(close.map(async (step) => step()));
      let timer: NodeJS.Timeout;
      const deadline = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 5000);
      });
      const results = await Promise.race([cleanup, deadline]).finally(() => clearTimeout(timer));
      if (!results || results.some((result) => result.status === 'rejected')) {
        failed = true;
        log.error(results ? 'Database cleanup failed' : 'Database cleanup timed out');
      }
      if (!failed) log.info('✅ Graceful shutdown completed');
      exit(failed ? 1 : 0);
    })();
    return running;
  };
}
