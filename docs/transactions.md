# Transactions

The server never holds keys. `POST /api/tx` builds the action against the market cache with a fresh read of the wallet's
obligation, simulates it, and returns it unsigned. A transaction that would fail comes back as a readable error and is
never sent.

## From click to confirmation

1. The page asks `POST /api/tx` for the action.
2. A first deposit also creates the user's Kamino accounts. When both don't fit in one transaction, that setup comes
   first (`final: false`): the page sends it, waits for the confirmation, then asks again for the action itself.
3. The wallet signs and sends. For wallets that can only sign, the backend sends through `POST /api/tx/send`; swaps and
   loops always go through the backend (`/api/swap-send`, `/api/loop-send`).
4. The page polls `GET /api/tx/:sig`. A confirmed transaction refreshes the market for everyone.

Borrow and withdraw limits come from Kamino and are rechecked against fresh prices and accrued interest before a
transaction is built. Withdrawals use the exact raw token allowance. Transient 502, 503 and 504 responses are retried
once, except when sending a signed transaction.

## Relaying a signed transaction

The relay is not an open one. `server/relay.ts` and `server/tx-intent.ts` accept a transaction only if:

- it is the exact message built here for that wallet, used once and before it expires (10 minutes for lending, seconds
  for swaps and loops). Read-only Lighthouse assertions appended by the wallet, as Phantom does, are the only addition
  allowed;
- the wallet is the fee payer and its signature is valid;
- no signer is on the sanctions list;
- every instruction calls a program on the allow-list.

If the RPC refuses the transaction in its simulation, nothing was sent and the user is told so. If its answer is lost,
the outcome is unknown: the page keeps the signature and checks it later instead of offering a retry.

## Error messages

Every simulation, relay refusal and on-chain failure goes through `server/errors.ts`, which finds the innermost failing
program and words its error for the user. A new feature gets readable errors by using `chainError` or `explain`.

## Error log

`server/tx-errors.ts` records every transaction that fails while it is built, simulated, relayed, or on-chain after
landing: action, market, amount, wallet, app version, program error and logs. Rows live in
`DATA_DIR/tx-errors/errors.db` (SQLite) and are deleted after 90 days. IPs are never stored.

Each failure is one of:

- `expected`: no SOL, balance, limits, slippage;
- `network`: busy RPC, congestion, expired transactions;
- `investigate`: everything else, and any transaction that passed simulation, landed and failed for a reason other than
  slippage.

```bash
node server/tx-errors.ts          # what to investigate, grouped by cause
node server/tx-errors.ts all      # every group
node server/tx-errors.ts <group>  # its last failures, with the program logs
```

In production, run it in the container: `docker compose exec -T app node server/tx-errors.ts`.

Phase `browser` is what only the page sees (`src/report.ts`): a wallet that fails to connect, sign or send, a
confirmation that never arrives, a crash in our own code. The page sends the message, page, wallet app and a coarse
browser name to `POST /api/page-error`. Refusals by the user are never sent. Anyone can call that endpoint, so read those
rows as claims, not facts.

Not covered: transactions whose page was closed before the outcome was read.
