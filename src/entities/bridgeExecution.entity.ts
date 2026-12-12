import { Column, PrimaryColumn } from 'typeorm';
import { bigIntNumberTransformer } from '../transformers/bigIntNumber.transformer';
import { hexTransformer } from '../transformers/hex.transformer';

export abstract class BridgeExecution {
  @PrimaryColumn({ type: 'text' })
  public readonly id!: string;

  @Column({ type: 'numeric', transformer: bigIntNumberTransformer })
  public readonly shares!: number;

  @Column({ type: 'bigint', transformer: bigIntNumberTransformer, name: 'block_number' })
  public readonly blockNumber!: number;

  @Column({ type: 'bytea', transformer: hexTransformer, name: 'transaction_hash' })
  public readonly transactionHash!: string;
}
