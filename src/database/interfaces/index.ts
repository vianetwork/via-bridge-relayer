import type { MessageSentRepository } from '../messageSent.repository';
import type { MessageWithdrawalExecutedRepository } from '../messageWithdrawalExecuted.repository';
import type { VaultControllerTransactionRepository } from '../vaultControllerTransaction.repository';

export type MessageSentSource = Pick<MessageSentRepository, 'getEventsSinceBlock'>;
export type WithdrawalSource = Pick<
  MessageWithdrawalExecutedRepository,
  'getEventsByTransactionHashes'
>;
export type WithdrawalStateSource = Pick<
  VaultControllerTransactionRepository,
  'getWithdrawalStateUpdatedEvents'
>;
