import {
  DataSource,
  Repository,
  FindOptionsSelect,
  FindOptionsWhere,
  DeepPartial,
  FindOptionsOrder,
  ObjectLiteral,
} from 'typeorm';
import { relayerDataSource, graphDataSource } from './typeorm.config';

// Track disconnect state per DataSource
const dataSourceDisconnectState = new Map<
  DataSource,
  {
    isDisconnecting: boolean;
    disconnectPromise: Promise<void> | null;
  }
>();

export abstract class BaseRepository<T extends ObjectLiteral> {
  protected dataSource: DataSource;
  protected repository!: Repository<T>;
  protected isConnected: boolean = false;

  constructor(
    private entityClass: new () => T,
    dataSource: DataSource
  ) {
    this.dataSource = dataSource;
    // Initialize disconnect state for this DataSource if not exists
    if (!dataSourceDisconnectState.has(dataSource)) {
      dataSourceDisconnectState.set(dataSource, {
        isDisconnecting: false,
        disconnectPromise: null,
      });
    }
  }

  async connect(): Promise<void> {
    if (!this.dataSource.isInitialized) {
      await this.dataSource.initialize();
    }

    this.repository = this.dataSource.getRepository(this.entityClass);
    this.isConnected = true;
  }

  async disconnect(): Promise<void> {
    this.isConnected = false;

    const state = dataSourceDisconnectState.get(this.dataSource);
    if (!state) return;

    // If disconnect is already in progress, wait for it to complete
    if (state.disconnectPromise) {
      return state.disconnectPromise;
    }

    // If already disconnecting or DataSource not initialized, skip
    if (state.isDisconnecting || !this.dataSource.isInitialized) {
      return;
    }

    state.isDisconnecting = true;
    state.disconnectPromise = this.dataSource
      .destroy()
      .catch(() => {
        console.error('Database disconnect failed');
      })
      .finally(() => {
        state.isDisconnecting = false;
        state.disconnectPromise = null;
      });

    return state.disconnectPromise;
  }

  isDbConnected(): boolean {
    return this.isConnected;
  }

  getRepository(): Repository<T> {
    if (!this.isConnected) {
      throw new Error('Database not connected');
    }
    return this.repository;
  }

  // Basic CRUD operations
  async create(data: DeepPartial<T>): Promise<T> {
    const repository = this.getRepository();
    return repository.save(repository.create(data));
  }

  async findById(id: string | number): Promise<T | null> {
    return this.getRepository().findOne({ where: { id } as any });
  }

  async findMany(
    findOptions: FindOptionsWhere<T> = {},
    select?: FindOptionsSelect<T>,
    limit?: number,
    order?: FindOptionsOrder<T>
  ): Promise<T[]> {
    return this.getRepository().find({
      where: findOptions,
      select,
      take: limit,
      order,
    });
  }

  async update(id: string | number, data: DeepPartial<T>): Promise<void> {
    await this.getRepository().update(id, data as any);
  }

  async delete(id: string | number): Promise<void> {
    await this.getRepository().delete(id);
  }

  async count(findOptions: FindOptionsWhere<T> = {}): Promise<number> {
    return this.getRepository().count({ where: findOptions });
  }
}

/**
 * Base repository for relayer entities (transactions, event cursors, etc.)
 * Uses the relayer DataSource which supports read/write and migrations.
 */
export abstract class RelayerBaseRepository<T extends ObjectLiteral> extends BaseRepository<T> {
  constructor(entityClass: new () => T) {
    super(entityClass, relayerDataSource);
  }
}

/**
 * Base repository for graph entities (subgraph data)
 * Uses the graph DataSource which is read-only with no migrations.
 */
export abstract class GraphBaseRepository<T extends ObjectLiteral> extends BaseRepository<T> {
  constructor(entityClass: new () => T) {
    super(entityClass, graphDataSource);
  }
}
