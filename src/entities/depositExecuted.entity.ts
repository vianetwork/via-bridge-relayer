import { l2GraphSchema } from '../utils/environment';
import { Entity, Column } from 'typeorm';
import { bigIntNumberTransformer } from '../transformers/bigIntNumber.transformer';
import { hexTransformer } from '../transformers/hex.transformer';
import { BridgeExecution } from './bridgeExecution.entity';

@Entity({ name: 'deposit_executed', schema: l2GraphSchema, synchronize: false })
export class DepositExecuted extends BridgeExecution {
  @Column({ type: 'numeric', transformer: bigIntNumberTransformer })
  public readonly nonce!: number;

  @Column({ type: 'bytea', transformer: hexTransformer })
  public readonly vault!: string;

  @Column({ type: 'bytea', transformer: hexTransformer })
  public readonly user!: string;
}
