import { getMetadataArgsStorage } from 'typeorm';
import '../../src/transaction/transaction.service';
import { typeOrmModuleOptions } from '../../src/database/typeorm.config';
import { GRAPH_ENTITIES, L1MessageSent, MessageWithdrawalExecuted } from '../../src/entities';

jest.mock('dotenv', () => ({
  config: () => {
    process.env.L1_GRAPH_SCHEMA = 'custom_l1';
    process.env.L2_GRAPH_SCHEMA = 'custom_l2';
    return {};
  },
}));

describe('typeorm.config', () => {
  test('the service loads .env before mapping both subgraph schemas', () => {
    const { tables } = getMetadataArgsStorage();
    for (const entity of GRAPH_ENTITIES) {
      const l1 = entity === L1MessageSent || entity === MessageWithdrawalExecuted;
      expect(tables.find((t) => t.target === entity)?.schema).toBe(l1 ? 'custom_l1' : 'custom_l2');
    }
  });

  test('module options contain expected defaults', () => {
    const options = typeOrmModuleOptions as any;
    expect(options.type).toBe('postgres');
    expect(options.migrationsRun).toBe(false);
    expect(typeof options.synchronize).toBe('boolean');
    expect(typeof options.logging).toBe('boolean');
    expect(options.applicationName).toBe('via-bridge-relayer');
  });
});
