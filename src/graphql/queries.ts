export const MESSAGE_SENT_QUERY = `
  query MessageSents($lastBlock: BigInt!, $afterId: ID!, $safeBlock: BigInt!, $limit: Int!) {
    messageSents(
      where: {
        and: [
          { blockNumber_lte: $safeBlock }
          { or: [{ blockNumber_gt: $lastBlock }, { blockNumber: $lastBlock, id_gt: $afterId }] }
        ]
      }
      orderBy: blockNumber
      orderDirection: asc
      first: $limit
    ) {
      id
      payload
      blockNumber
      blockTimestamp
      transactionHash
    }
  }
`;

export const MESSAGE_WITHDRAWAL_EXECUTED_BY_HASHES_QUERY = `
  query MessageWithdrawalExecutedsByHashes($hashes: [Bytes!]!) {
    messageWithdrawalExecuteds(
      where: { transactionHash_in: $hashes }
      first: 1000
    ) {
      id
      vaultNonce
      l1Vault
      receiver
      shares
      blockNumber
      transactionHash
    }
  }
`;

export const WITHDRAWAL_STATE_UPDATED_BY_L1_BATCH_QUERY = `
  query WithdrawalStateUpdatedsByL1Batch($l1Batches: [BigInt!]!, $maxBlock: BigInt!, $limit: Int!) {
    withdrawalStateUpdateds(
      where: { l1Batch_in: $l1Batches, blockNumber_lte: $maxBlock }
      orderBy: blockNumber
      orderDirection: asc
      first: $limit
    ) {
      id
      l1Batch
      exchangeRate
      messageCount
      blockNumber
      blockTimestamp
      transactionHash
    }
  }
`;
