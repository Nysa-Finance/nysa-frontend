# Wallets

Desktop wallets are found through the Wallet Standard. Phones have no extensions, so there are three more ways in.

| Where | How | Who sends a lending or vault transaction |
|---|---|---|
| Desktop extensions | Wallet Standard | The wallet |
| Android (Chrome) | Solana Mobile Wallet Adapter | The wallet |
| iOS (Safari) | Phantom and Solflare deeplinks | The backend |
| Any device | WalletConnect | The backend |

Swaps and loops are always signed by the wallet and sent by the backend, whatever the wallet.

## Android

`@solana-mobile/wallet-standard-mobile`, loaded only on Android, registers as a Wallet Standard wallet. Connecting and
signing open the wallet app, then return to the browser. It talks to the app over `ws://localhost`, allowed in the CSP.
Its React Native peers are replaced by empty packages in `vendor/`: the web build never imports them.

## iOS

`src/wallets.ts` implements Phantom's and Solflare's deeplink protocol (connect and `signTransaction`, encrypted with
tweetnacl). The page leaves for the wallet app and comes back with the answer, so the pending action survives the reload
in `localStorage`. iOS opens apps only on a tap, so the handoff card (`WalletHandoff.vue`) asks for one before each trip.
The signed transaction goes through [the relay](transactions.md#relaying-a-signed-transaction). The round trip is covered
by `src/wallets.test.ts`.

## WalletConnect

Trust Wallet, Exodus, OKX, Bitget, Ledger Live and others connect through `src/walletconnect.ts`. Reown's AppKit shows the
QR code and the list of wallets; on a phone it opens the chosen app.

- It shows only when `WALLETCONNECT_PROJECT_ID` (`shared/config.ts`) is set. The id is public by design: Reown accepts it
  only from the project's allowed domains, so a fork needs its own.
- The connection is ours (`manualWCControl`): one `@walletconnect/universal-provider`, the same version AppKit uses, both
  pinned. It is wrapped as a Wallet Standard wallet, so the store treats it like the others, and the session survives
  reloads.
- Both Solana mainnet ids are accepted: the genesis hash and the truncated one some wallets still use.
- It loads only when someone picks WalletConnect, with telemetry and AppKit analytics off.
- A wallet that returns only the signature gets it placed at its signer slot (`withSignature`).
- MetaMask Mobile doesn't support Solana over WalletConnect yet
  ([metamask-mobile#41432](https://github.com/MetaMask/metamask-mobile/pull/41432), December 2026): it pairs, but without
  a Solana account. Its browser extension works like the others.

The round trip, server checks included, is covered by `src/store-walletconnect.test.ts`. The hosts WalletConnect needs are
in the CSP, in the `Caddyfile`.
