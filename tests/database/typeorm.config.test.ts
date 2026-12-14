import { getMetadataArgsStorage } from 'typeorm';

const originalEnv = process.env;

afterEach(() => {
  process.env = originalEnv;
  jest.resetModules();
});

test.each([
  { source: 'defaults', env: {}, file: {}, expected: ['sgd3', 'sgd2'] },
  {
    source: 'file',
    env: {},
    file: { L1_GRAPH_SCHEMA: 'file_l1', L2_GRAPH_SCHEMA: 'file_l2' },
    expected: ['file_l1', 'file_l2'],
  },
  {
    source: 'process over file',
    env: { L1_GRAPH_SCHEMA: 'env_l1', L2_GRAPH_SCHEMA: 'env_l2' },
    file: { L1_GRAPH_SCHEMA: 'file_l1', L2_GRAPH_SCHEMA: 'file_l2' },
    expected: ['env_l1', 'env_l2'],
  },
])('graph readers use schema names from $source', async ({ env, file, expected }) => {
  process.env = { ...originalEnv };
  delete process.env.L1_GRAPH_SCHEMA;
  delete process.env.L2_GRAPH_SCHEMA;
  Object.assign(process.env, env);
  jest.doMock('dotenv', () => ({
    config: (options?: { override?: boolean }) => {
      jest.requireActual('dotenv').populate(process.env, file, options);
      return { parsed: file };
    },
  }));

  await import('../../src/transaction/transaction.service');
  const { L1MessageSent, L2MessageSent, MessageWithdrawalExecuted, DepositExecuted } =
    await import('../../src/entities');
  const { appConfig } = await import('../../src/utils/config');
  const schema = (target: unknown) =>
    getMetadataArgsStorage().tables.find((table) => table.target === target)?.schema;
  expect([schema(L1MessageSent), schema(L2MessageSent)]).toEqual(expected);
  expect([schema(MessageWithdrawalExecuted), schema(DepositExecuted)]).toEqual(expected);
  expect([appConfig.l1GraphSchema, appConfig.l2GraphSchema]).toEqual(expected);
});

test('module options contain expected defaults', async () => {
  const { typeOrmModuleOptions } = await import('../../src/database/typeorm.config');
  expect(typeOrmModuleOptions).toMatchObject({
    type: 'postgres',
    migrationsRun: false,
    synchronize: expect.any(Boolean),
    logging: expect.any(Boolean),
    applicationName: 'via-bridge-relayer',
  });
});

test('migration CLI targets the app database when only individual settings are supplied', async () => {
  process.env = { ...originalEnv, DATABASE_HOST: 'relayer.example', DATABASE_NAME: 'fixture' };
  delete process.env.DATABASE_URL;
  jest.doMock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
  const { default: cli } = await import('../../src/database/typeorm.cli');
  const { relayerDataSource } = await import('../../src/database/typeorm.config');
  expect(cli.driver.database).toBe('fixture');
  expect(cli.driver.database).toBe(relayerDataSource.driver.database);
  expect(cli.options.synchronize).toBe(false);
  expect(cli.options.migrations).toEqual(['src/migrations/*.ts']);
  expect(relayerDataSource.options.migrations).toEqual(['dist/migrations/*.js']);
});
