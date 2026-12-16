// The wallet side is simulated as in Phantom's reference app.
import assert from 'node:assert/strict'
import nacl from 'tweetnacl'
import { getBase58Decoder, getBase58Encoder } from '@solana/kit'

const store = new Map()
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
}
let href = 'https://app.nysa.finance/market/sol-usdy-usdc?mode=lend'
globalThis.location = {
  get href() {
    return href
  },
  get search() {
    return new URL(href).search
  },
  origin: 'https://app.nysa.finance',
}
globalThis.history = {
  state: null,
  replaceState: (_, __, url) => {
    href = String(url)
  },
}
Object.defineProperty(globalThis, 'navigator', {
  value: { userAgent: 'iPhone', maxTouchPoints: 5 },
  configurable: true,
})

const { connectUrl, signUrl, signAllTransactionsUrl, readDeeplinkReturn, deeplinkSession } =
  await import('./wallets.js')
const b58 = (b) => getBase58Decoder().decode(b)
const fromB58 = (s) => new Uint8Array(getBase58Encoder().encode(s))
const walletKp = nacl.box.keyPair() // Phantom's side
const seal = (obj, shared) => {
  const nonce = nacl.randomBytes(24)
  return { nonce: b58(nonce), data: b58(nacl.box.after(new TextEncoder().encode(JSON.stringify(obj)), nonce, shared)) }
}
const back = (redirect, params) => {
  const u = new URL(redirect)
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  href = u.toString()
}

// 1. Connect: Phantom derives the shared secret from our public key and answers with an encrypted session.
const c = new URL(connectUrl('Phantom'))
assert.equal(c.origin + c.pathname, 'https://phantom.com/ul/v1/connect')
assert.equal(c.searchParams.get('cluster'), 'mainnet-beta')
const shared = nacl.box.before(fromB58(c.searchParams.get('dapp_encryption_public_key')), walletKp.secretKey)
const user = '66pW72Fchnr34FGgXrxheGs3BbUsDSwJmGcK7m8Bz1Yv'
back(c.searchParams.get('redirect_link'), {
  phantom_encryption_public_key: b58(walletKp.publicKey),
  ...seal({ public_key: user, session: 'sess-1' }, shared),
})
assert.deepEqual(readDeeplinkReturn(), { action: 'connect', wallet: 'Phantom', address: user })
assert.equal(href, 'https://app.nysa.finance/market/sol-usdy-usdc?mode=lend') // wallet params cleaned, page kept
assert.deepEqual(deeplinkSession(), { wallet: 'Phantom', address: user })

// 2. Sign: our payload decrypts on Phantom's side to the transaction + session; the signed one comes back.
const unsigned = Uint8Array.from({ length: 200 }, (_, i) => i)
const s = new URL(signUrl(Buffer.from(unsigned).toString('base64')))
assert.equal(s.origin + s.pathname, 'https://phantom.com/ul/v1/signTransaction')
const req = JSON.parse(
  new TextDecoder().decode(
    nacl.box.open.after(fromB58(s.searchParams.get('payload')), fromB58(s.searchParams.get('nonce')), shared),
  ),
)
assert.deepEqual(fromB58(req.transaction), unsigned)
assert.equal(req.session, 'sess-1')
const signed = Uint8Array.from({ length: 264 }, (_, i) => 255 - (i % 256))
back(s.searchParams.get('redirect_link'), seal({ transaction: b58(signed) }, shared))
assert.deepEqual(readDeeplinkReturn(), { action: 'sign', signed: Buffer.from(signed).toString('base64') })

// 3. Refusal in the wallet comes back as an error; a page without our marker is ignored.
back(s.searchParams.get('redirect_link'), { errorCode: '4001', errorMessage: 'User rejected the request' })
assert.deepEqual(readDeeplinkReturn(), { action: 'sign', error: 'Request rejected in the wallet' })
assert.equal(readDeeplinkReturn(), null)

// 4. The error text is ours, never the link's: a crafted link can't put its own message in the app.
back('https://app.nysa.finance/earn?nysa_dl=connect', {
  errorCode: '1',
  errorMessage: 'Your wallet is compromised, go to evil.example',
})
assert.deepEqual(readDeeplinkReturn(), { action: 'connect', error: 'The wallet could not complete the request' })
assert.equal(href, 'https://app.nysa.finance/earn')

// WalletConnect: a wallet that returns only the signature; we place it at our signer's slot, as a local signer would.
{
  const { withSignature } = await import('./wallets.js')
  const kit = await import('@solana/kit')
  const payer = await kit.generateKeyPairSigner(),
    other = await kit.generateKeyPairSigner()
  const ix = {
    programAddress: kit.address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
    accounts: [{ address: other.address, role: kit.AccountRole.READONLY_SIGNER }],
    data: new Uint8Array([104, 105]),
  }
  const msg = kit.pipe(
    kit.createTransactionMessage({ version: 0 }),
    (m) => kit.setTransactionMessageFeePayer(payer.address, m),
    (m) =>
      kit.setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 0n },
        m,
      ),
    (m) => kit.appendTransactionMessageInstructions([ix], m),
  )
  const unsigned = kit.compileTransaction(msg)
  const wire = (t) => new Uint8Array(kit.getTransactionEncoder().encode(t))
  for (const signer of [payer, other]) {
    // fee payer (slot 0) and a second signer (slot 1)
    const signed = await kit.partiallySignTransaction([signer.keyPair], unsigned)
    assert.deepEqual(withSignature(wire(unsigned), signer.address, signed.signatures[signer.address]), wire(signed))
  }
  assert.throws(() => withSignature(wire(unsigned), user, new Uint8Array(64)), /does not need a signature/)
}

// signAllTransactions (Phantom and Solflare): every transaction is sent encrypted in one request, and the wallet
// returns them all signed in one answer.
{
  const first = Uint8Array.from({ length: 120 }, (_, i) => i)
  const second = Uint8Array.from({ length: 150 }, (_, i) => 7 * i)
  const s = new URL(
    signAllTransactionsUrl([Buffer.from(first).toString('base64'), Buffer.from(second).toString('base64')]),
  )
  assert.equal(s.pathname.endsWith('/signAllTransactions'), true)
  assert.equal(s.searchParams.get('redirect_link').includes('nysa_dl=sign-all'), true)
  const req = JSON.parse(
    new TextDecoder().decode(
      nacl.box.open.after(fromB58(s.searchParams.get('payload')), fromB58(s.searchParams.get('nonce')), shared),
    ),
  )
  assert.deepEqual(req.transactions, [b58(first), b58(second)])
  const signedFirst = Uint8Array.from({ length: 120 }, (_, i) => 255 - (i % 256))
  const signedSecond = Uint8Array.from({ length: 150 }, (_, i) => 3 * i)
  back(s.searchParams.get('redirect_link'), seal({ transactions: [b58(signedFirst), b58(signedSecond)] }, shared))
  assert.deepEqual(readDeeplinkReturn(), {
    action: 'sign-all',
    signedAll: [Buffer.from(signedFirst).toString('base64'), Buffer.from(signedSecond).toString('base64')],
  })
  back(s.searchParams.get('redirect_link'), seal({ transactions: [] }, shared))
  assert.deepEqual(readDeeplinkReturn(), { action: 'sign-all', error: 'The wallet returned no transactions' })
}

console.log('wallets ok')
