import { gracefulShutdown } from '../../src/utils/gracefulShutdown';

jest.mock('../../src/utils/logger', () => ({ log: { info: jest.fn(), error: jest.fn() } }));

function run(stopped: Promise<boolean>, closeFails = false) {
  const exit = jest.fn();
  const closed: string[] = [];
  const close = ['relayer', 'graph'].map((name) => async () => {
    if (closeFails && name === 'relayer') throw new Error('close failed');
    closed.push(name);
  });
  return { shutdown: gracefulShutdown(() => stopped, close, exit), exit, closed };
}

test('a clean stop closes every resource and exits 0', async () => {
  const { shutdown, exit, closed } = run(Promise.resolve(true));
  await shutdown('SIGTERM');
  expect(closed).toEqual(['relayer', 'graph']);
  expect(exit).toHaveBeenCalledWith(0);
});

test('a worker failure still closes every resource and exits 1', async () => {
  const { shutdown, exit, closed } = run(Promise.resolve(false));
  await shutdown('SIGTERM');
  expect(closed).toEqual(['relayer', 'graph']);
  expect(exit).toHaveBeenCalledWith(1);
});

test('a fatal event during the drain drains once and exits 1', async () => {
  let finish!: (stopped: boolean) => void;
  const { shutdown, exit, closed } = run(new Promise((resolve) => (finish = resolve)));
  const draining = shutdown('SIGTERM');
  const again = shutdown('unhandledRejection');
  finish(true);
  await Promise.all([draining, again]);
  expect(closed).toEqual(['relayer', 'graph']);
  expect(exit).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledWith(1);
});

test('a cleanup error still closes the rest and exits 1', async () => {
  const { shutdown, exit, closed } = run(Promise.resolve(true), true);
  await shutdown('SIGTERM');
  expect(closed).toEqual(['graph']);
  expect(exit).toHaveBeenCalledWith(1);
});
