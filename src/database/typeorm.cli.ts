import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { relayerDbUrl } from './typeorm.config';
import { RELAYER_ENTITIES } from '../entities';

export default new DataSource({
  type: 'postgres',
  url: relayerDbUrl,
  synchronize: false,
  logging: true,
  entities: RELAYER_ENTITIES,
  migrations: ['src/migrations/*.ts'],
});
