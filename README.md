# Nysa

The web app at [app.nysa.finance](https://app.nysa.finance): earn yield on stablecoins, borrow against tokenized
real-world assets and open leveraged loops on Solana, through [Kamino](https://kamino.com) markets and vaults curated by
Nysa Finance.

This repository holds the interface (Vue 3 and Vite) and its backend (Node, no framework). The lending programs are
Kamino's: there are no smart contracts here. The backend never holds keys: it builds and simulates transactions, and the
user's wallet signs them.

## Quick start

You need Node 26 (see `.nvmrc`).

```bash
npm install
npm run dev      # http://localhost:5173, using the public backend at app.nysa.finance
```

That is enough to work on the interface. To run the backend too, put a Solana mainnet RPC URL in `.env`:

```bash
cp .env.example .env                              # then set SOLANA_RPC
npm run server                                    # http://localhost:3000
API_TARGET=http://localhost:3000 npm run dev      # the interface on your backend
```

Everything else in `.env.example` is optional. Without a Jupiter API key, swaps and loops stay off.

> The app works on Solana mainnet: a transaction you sign in development moves real funds. To try transactions without
> risk, use a [local fork](docs/testing.md#local-mainnet-fork).

## Commands

| Command | What it does |
|---|---|
| `npm test` | Unit and integration tests, offline |
| `npm run typecheck` | Type check of code and tests |
| `npm run format` | Format the code with Prettier |
| `npm run build` | Production build of the interface, in `dist/` |
| `npm run test:e2e` | Lands every transaction on a local mainnet fork (needs [Surfpool](docs/testing.md#end-to-end)) |

## Layout

| Folder | Content |
|---|---|
| `src/` | The interface: pages, components, store, wallets |
| `server/` | The backend: chain reads, transaction building, relay, API routes |
| `shared/` | Used by both: markets and tokens, formatting, lending math |
| `scripts/` | Deploy, one-off tools and local-fork helpers |
| `tests/` | End-to-end test and fixtures; unit tests sit next to the code they cover |
| `vendor/` | Small replacements for third-party packages we don't want in the build |

Tests aside, `src/` never imports `server/`, and `server/` imports only `shared/`.

## Documentation

- [Architecture](docs/architecture.md): how the parts fit together, module by module
- [Transactions](docs/transactions.md): building, simulating, relaying, and the error log
- [Wallets](docs/wallets.md): extensions, Android, iOS and WalletConnect
- [Earn vaults and Farm Points](docs/earn-and-points.md)
- [Swaps and loops](docs/swaps-and-loops.md): checks, limits and release switches
- [Market data](docs/market-data.md): realized APY, market updates, liquidations
- [Testing](docs/testing.md): tests, end-to-end run, local fork
- [Deployment](docs/deployment.md): Docker setup, configuration, backups

Guides for users are in the [Nysa docs](https://nysa-finance.gitbook.io/nysa).

## Contributing

Issues and pull requests are welcome: start from [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities only as
described in [SECURITY.md](SECURITY.md), never in a public issue.

## License

[MIT](LICENSE) © 2026 Nysa Finance
