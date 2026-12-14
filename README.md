# Via Bridge Relayer

A TypeScript-based blockchain bridge relayer that monitors and processes bridge events between Ethereum and Via networks. The relayer loads bridge initiation events from a subgraph, processes them, and maintains a comprehensive database of all bridge operations.

## Features

- **Subgraph Integration**: Loads bridge initiation events (`MessageSent`) from L1 and L2 subgraphs
- **Automatic Transaction Processing**: Processes bridge transactions automatically with configurable workers
- **Database Integration**: Stores all transactions in PostgreSQL with TypeORM
- **Reliable RPC Connections**: Uses ethers.js with failover provider support for stable blockchain connectivity
- **Comprehensive Logging**: Detailed logging with Winston for monitoring and debugging
- **Event-driven Architecture**: React to bridge events with proper status tracking

## Supported Events

### Ethereum Bridge (L1)

- `MessageSent`: Bridge initiation event (loaded from L1 subgraph)
- `MessageWithdrawalExecuted`: Bridge finalization event (loaded from L1 subgraph)

### Via Bridge (L2)

- `MessageSent`: Bridge initiation event (loaded from L2 subgraph)
- `DepositExecuted`: Bridge finalization event (loaded from L2 subgraph)

## Prerequisites

- Node.js 18+
- PostgreSQL database with subgraph data
- Access to Ethereum and Via RPC endpoints
- Bridge contract addresses
- Relayer private key for transaction signing

## Installation

1. Clone the repository:

```bash
git clone <repository-url>
cd via-relayer
```

2. Install dependencies:

```bash
npm install
```

3. Set up environment variables:

```bash
cp .env.example .env
# Edit .env with your configuration
```

4. Create the database:

```bash
npm run create-db
```

5. Run database migrations:

```bash
npm run migration:run
```

## Configuration

Copy `.env.example` to `.env` and configure the following variables:

### Network Configuration

- `ETH_URL`: Ethereum RPC URL (e.g., `http://localhost:8545` or `https://mainnet.infura.io/v3/YOUR-PROJECT-ID`)
- `VIA_URL`: Via RPC URL (e.g., `http://localhost:8546`)
- `ETH_FALLBACK_URLS`: Comma-separated fallback Ethereum RPC URLs
- `VIA_FALLBACK_URLS`: Comma-separated fallback Via RPC URLs

### Contract Addresses

- `ETHEREUM_BRIDGE_ADDRESS`: Address of the Ethereum bridge contract
- `VIA_BRIDGE_ADDRESS`: Address of the Via bridge contract

### Relayer Configuration

- `RELAYER_PRIVATE_KEY`: Private key of the relayer wallet for signing transactions
- `WORKER_POLLING_INTERVAL`: Polling interval for worker threads (in milliseconds)
- `ETH_WAIT_BLOCK_CONFIRMATIONS`: Block confirmations for Ethereum events
- `VIA_WAIT_BLOCK_CONFIRMATIONS`: Block confirmations for Via events
- `TRANSACTION_BATCH_SIZE`: Number of events to process per batch

### Database Configuration

- `DATABASE_URL`: Complete PostgreSQL connection string (alternative to individual settings)
- `DATABASE_HOST`: Database host (default: localhost)
- `DATABASE_PORT`: Database port (default: 5432)
- `DATABASE_USER`: Database username (default: postgres)
- `DATABASE_PASSWORD`: Database password (default: postgres)
- `DATABASE_NAME`: Database name

### Subgraph Configuration

For the two schema names, the process environment takes precedence over `.env`. Missing or empty values use the defaults below.

- `L1_GRAPH_SCHEMA`: PostgreSQL schema for L1 subgraph data (default `sgd3`)
- `L2_GRAPH_SCHEMA`: PostgreSQL schema for L2 subgraph data (default `sgd2`)

## Usage

### Development Mode

```bash
npm run dev
```

### Production Mode

```bash
npm run build
npm start
```

### Database Operations

Migration generation compares the relayer entities with the database and writes a file. Review it before running migrations. On upgrades, verify migration history first. Before the batch-finalization migration, status 5 meant VaultUpdated. After it, status 5 means L1BatchFinalized and 6 means VaultUpdated. If the history is missing or inconsistent, stop and obtain owner approval before repairing any rows.

```bash
# Create database
npm run create-db

# Generate migration
npm run migration:generate -- src/migrations/DescribeChange

# Run migrations
npm run migration:run

# Revert last migration
npm run migration:revert
```

### Monitoring

```bash
# Watch for TypeScript changes
npm run watch

# Development with auto-restart
npm run dev:watch
```

## How It Works

### Relay and confirmation

1. Read `MessageSent` events in block and ID order. Start at the latest recorded origin block, including all its IDs, or the configured start if higher. Page past known hashes. An Ethereum probe with no new hashes needs no RPC head. After a head read, start again at the inclusive block and apply the configured depth.
2. Check the destination message manager. A failed check defers the batch. Skip delivered messages. Sign the destination call and commit a Pending row with both transaction hashes before broadcasting. A competing claim or failed write cannot send.
3. For deposits and withdrawals, page through Pending rows for that origin by ID and look up their execution hashes. Read the destination head only for an indexed match above the start height. Check the index again and enforce confirmation depth. Finalize only rows that are still Pending. A later execution cannot hide an earlier or same-block match.

Pending records the destination hash before broadcast. The database holds the message payload and hash, but lacks the signed transaction bytes needed to resume a send after a crash.

- **Sending to Ethereum.** On a first-attempt `INSUFFICIENT_FUNDS` rejection, the relayer stops the batch and tries to release the Pending row matching both hashes. If the release succeeds, the next poll rechecks delivery before signing. If the release fails and the row remains, discovery skips it even after funding. An operator must investigate. The failover provider counts its own retries and sends the same bytes. An HTTP 429, a lost response or a nonce conflict keeps the claim even if a later attempt reports low balance.
- **Sending to Via.** The native provider returns numeric errors and can retry a throttled request internally. A low-balance reply can follow an earlier send. The claim stays Pending and funding the wallet alone does not restart this relay.

Discovery skips recorded source hashes, including Failed rows. After the timeout, the stale worker marks a missing or reverted receipt Failed. A missing receipt does not prove that the network rejected the transaction. Check the destination hash and message state before intervention. Obtain owner approval before repairing any existing row.

Run one relayer process per signing key and per relayer database. The relayer serializes nonce selection and submission within a process, including Ethereum vault updates. Independent processes coordinate neither nonces nor discovery: a released claim can be skipped when another process has already claimed a later block.

On shutdown, the relayer stops accepting new submissions. Workers have up to `SHUTDOWN_TIMEOUT` milliseconds to drain (default 30000). Both database connections then close concurrently with a shared five-second deadline. A timeout, worker failure, cleanup failure or fatal signal produces a nonzero exit. Compose allows ten seconds beyond the drain timeout for cleanup and exit.

### Detailed Flow Diagram

```
┌─────────────────┐    ┌─────────────────┐
│   L1 Subgraph   │    │   L2 Subgraph   │
│  (Ethereum)     │    │     (Via)       │
└─────────────────┘    └─────────────────┘
         │                       │
         │ MessageSent           │ MessageSent
         │ events                │ events
         ▼                       ▼
┌─────────────────────────────────────────┐
│        BridgeInitiatedHandler           │
│  ┌─────────────────────────────────────┐│
│  │  - Query events from subgraph       ││
│  │  - Check source and delivery state  ││
│  │  - Sign and commit Pending row      ││
│  │  - Broadcast the signed transaction ││
│  └─────────────────────────────────────┘│
└─────────────────────────────────────────┘
         │
         ▼
┌─────────────────────────────────────────┐
│           Database Layer                │
│  ┌─────────────────────────────────────┐│
│  │      Transactions Table             ││
│  │  - bridgeInitiatedTransactionHash  ││
│  │  - finalizedTransactionHash        ││
│  │  - status, origin, payload         ││
│  │  - originBlockNumber, blockNumber  ││
│  └─────────────────────────────────────┘│
└─────────────────────────────────────────┘
         │
         ▼
┌─────────────────────────────────────────┐
│        BridgeFinalizeHandler            │
│  ┌─────────────────────────────────────┐│
│  │  - Query executed events            ││
│  │  - Match to pending transactions    ││
│  │  - Update status to FINALIZED       ││
│  └─────────────────────────────────────┘│
└─────────────────────────────────────────┘
```

## Architecture

### Core Components

- `TransactionService` runs three Ethereum-origin workers and seven Via-origin workers. Each `TransactionProcessor` runs one handler and defers the next poll on failure.
- `BridgeInitiatedHandler` discovers and submits messages. `BridgeFinalizeHandler` reconciles confirmed executions. `StalePendingTransactionHandler` checks receipts for overdue attempts.
- `TransactionRepository` stores relay attempts. `MessageSentRepository` reads either local subgraph. `DepositExecutedRepository` and `MessageWithdrawalExecutedRepository` read local executions. `SubgraphRepository` provides the optional GraphQL reads for Ethereum.

### Database Schema

The relayer maintains the following key table:

**transactions**

- `id`: Primary key
- `origin`: Bridge origin (Ethereum=0, Via=1)
- `status`: Transaction status (New, Pending, Finalized, Failed)
- `bridgeInitiatedTransactionHash`: Original transaction hash
- `finalizedTransactionHash`: Relayer's finalization transaction hash
- `blockNumber`: Finalization block number
- `originBlockNumber`: Original event block number
- `payload`: Message payload
- `eventType`: Type of bridge event
- `subgraphId`: ID from subgraph

### Worker Architecture

The relayer uses a worker-based architecture for processing transactions:

- **Transaction Workers**: Process bridge transactions for each status type
- **Parallel Processing**: Separate workers for Ethereum and Via origins
- **Configurable Polling**: Adjustable polling interval for worker threads

## API Reference

### Environment Variables

| Variable                       | Description                      | Default                            | Required |
| ------------------------------ | -------------------------------- | ---------------------------------- | -------- |
| `ETH_URL`                      | Ethereum RPC URL                 | `http://host.docker.internal:8545` | Yes      |
| `VIA_URL`                      | Via RPC URL                      | `http://host.docker.internal:8546` | Yes      |
| `ETHEREUM_BRIDGE_ADDRESS`      | Ethereum bridge contract address | -                                  | Yes      |
| `VIA_BRIDGE_ADDRESS`           | Via bridge contract address      | -                                  | Yes      |
| `RELAYER_PRIVATE_KEY`          | Relayer wallet private key       | -                                  | Yes      |
| `WORKER_POLLING_INTERVAL`      | Worker polling interval (ms)     | `5000`                             | No       |
| `ETH_WAIT_BLOCK_CONFIRMATIONS` | Ethereum block confirmations     | `6`                                | No       |
| `VIA_WAIT_BLOCK_CONFIRMATIONS` | Via block confirmations          | `6`                                | No       |
| `TRANSACTION_BATCH_SIZE`       | Events per batch                 | `25`                               | No       |
| `L1_GRAPH_SCHEMA`              | L1 subgraph schema               | `sgd3`                             | No       |
| `L2_GRAPH_SCHEMA`              | L2 subgraph schema               | `sgd2`                             | No       |
| `DATABASE_URL`                 | PostgreSQL connection string     | -                                  | No       |
| `DATABASE_HOST`                | Database host                    | `localhost`                        | No       |
| `DATABASE_PORT`                | Database port                    | `5432`                             | No       |
| `DATABASE_USER`                | Database username                | `postgres`                         | No       |
| `DATABASE_PASSWORD`            | Database password                | `postgres`                         | No       |
| `DATABASE_NAME`                | Database name                    | `via_relayer`                      | No       |
| `NODE_ENV`                     | Environment mode                 | `development`                      | No       |
| `LOG_LEVEL`                    | Logging level                    | `info`                             | No       |
| `ENABLE_FILE_LOGGING`          | Enable file logging              | `true`                             | No       |

## Development

### Project Structure

```
src/
├── common/           # Common utilities and workers
├── contracts/        # Contract ABIs and interfaces
├── database/         # Database configuration and repositories
├── entities/         # TypeORM entities
├── migrations/       # Database migrations
├── transaction/      # Transaction processing logic
│   └── handlers/     # Event handlers
├── transformers/     # Data transformers
├── types/           # TypeScript type definitions
└── utils/           # Utility functions
```

### Running Tests

```bash
npm test
```

### Checks

CI runs these on Node 24 (24.11 or newer). Run them before opening a pull request.

```bash
npm ci --ignore-scripts
npm run build
npm run format:check   # npm run format rewrites files with Oxfmt
npm run konsistent     # class exports named after their file, re-exports only in the listed index files
npm test
npm run check:dupes    # jscpd: copies of 5+ lines and 50 tokens in src, contract ABIs excluded
```

Keep the duplication limit in `.jscpd.json` at or below the measured percentage. `npm run health` reports without failing.

### Logging

The relayer uses Winston for logging with the following levels:

- `error`: Error messages
- `warn`: Warning messages
- `info`: Information messages
- `debug`: Debug messages

Logs are output to console by default, with optional file logging in production.

### Production Considerations

- Set `NODE_ENV=production`
- Configure database connection pooling
- Set up log rotation for file logging
- Monitor RPC provider connection health
- Set up alerts for bridge event processing failures
- Configure appropriate worker polling intervals for your network conditions

## Troubleshooting

### Common Issues

1. **RPC Connection Errors**
   - Check network connectivity to blockchain endpoints
   - Verify RPC URLs are correct and accessible
   - Check firewall settings
   - Monitor rate limits on RPC providers

2. **Database Connection Issues**
   - Verify PostgreSQL is running
   - Check database credentials
   - Ensure database and subgraph schemas exist

3. **Missing Events**
   - Check subgraph indexing status
   - Verify subgraph schema names in configuration
   - Check block confirmation settings

4. **Transaction Failures**
   - Verify relayer wallet has sufficient gas tokens
   - Check relayer private key is valid
   - Monitor for contract-level restrictions

### Monitoring

The relayer provides comprehensive logging for monitoring:

- RPC provider connection status
- Event processing statistics
- Database operation status
- Transaction processing metrics
- Worker thread activity and health

## Docker

Set both bridge and message manager addresses, the signer and RPC endpoints in `.env`. Point `GRAPH_DATABASE_URL` at a populated Graph database or set the individual Graph connection fields. The bundled PostgreSQL instance starts empty. It does not index events. Set `L1_GRAPH_SCHEMA` and `L2_GRAPH_SCHEMA` to match the indexed tables.

```bash
docker compose up -d
```

This starts:

- PostgreSQL database
- Via Relayer application

## License

MIT License

## Contributing

1. Fork the repository
2. Create a feature branch
3. Commit your changes
4. Push to the branch
5. Create a Pull Request

## Support

For support and questions, please check the documentation or create an issue in the repository.
