import { l1GraphSchema } from '../utils/environment';
import { Entity, Column } from 'typeorm';
import { bigIntNumberTransformer } from '../transformers/bigIntNumber.transformer';
import { hexTransformer } from '../transformers/hex.transformer';
import { BridgeExecution } from './bridgeExecution.entity';

@Entity({
  name: 'message_withdrawal_executed',
  schema: l1GraphSchema,
  synchronize: false,
})
export class MessageWithdrawalExecuted extends BridgeExecution {
  @Column({ type: 'numeric', transformer: bigIntNumberTransformer, name: 'vault_nonce' })
  public readonly vaultNonce!: number;

  @Column({ type: 'bytea', transformer: hexTransformer, name: 'l_1_vault' })
  public readonly l1Vault!: string;

  @Column({ type: 'bytea', transformer: hexTransformer })
  public readonly receiver!: string;
}
