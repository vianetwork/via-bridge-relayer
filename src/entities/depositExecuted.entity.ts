import { Entity, Column } from 'typeorm';
import { bigIntNumberTransformer } from '../transformers/bigIntNumber.transformer';
import { hexTransformer } from '../transformers/hex.transformer';
import { BridgeExecution } from './bridgeExecution.entity';

@Entity({ name: 'deposit_executed', schema: process.env.L2_GRAPH_SCHEMA, synchronize: false })
export class DepositExecuted extends BridgeExecution {
  @Column({ type: 'numeric', transformer: bigIntNumberTransformer })
  public readonly nonce!: number;

  @Column({ type: 'bytea', transformer: hexTransformer })
  public readonly vault!: string;

  @Column({ type: 'bytea', transformer: hexTransformer })
  public readonly user!: string;
}
