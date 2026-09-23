# @anafi/sdk

The shared TypeScript client for talking to an Anafi backend + engine from a browser. It is the wire layer `frontend/webapp` builds on (`frontend/AGENTS.md`'s "Shared code"), constructing the same delegation-grant hash, enforcer terms, DSL commitment and chain-scoped seal tag the Rust side does, byte-for-byte against generated vectors — and the same HPKE envelope, whose ciphertext is checked for shape rather than against a vector (see "Cross-language test vectors").

## The client surface

`createAnafiClient(config)` returns an `AnafiClient`:

- `readEngineEncKey()` — reads the engine's current X25519 public key from `AnafiRegistry` on chain.
- `predictWallet(eoa)` / `isWalletDeployed(aa)` — the EOA's deterministic CREATE2 wallet address, and whether anything is deployed at it yet. Together they decide between onboarding and the steady-state flows. The probe reads the code at the address and **throws where that read failed**, rather than answering `false`: "no code here" is a claim about the account, and a caller reads it as one that can have granted nothing.
- `provisionWallet(eoa)` — `POST /api/wallets/provision`; deploys the wallet ahead of time. Not part of onboarding, which deploys it inside its own operation.
- `onboard({ eoa, yaml, salt, perTxMax, grantSalt })` — **two prompts, one transaction**, deployed or not: signs the first delegation grant, stages the first DSL, then signs one batched operation that activates that grant and commits that rule — with an `initCode` that deploys the wallet when it does not exist yet, and without one when it already has code but holds no live grant (revoked, or separately provisioned). The one costlier path is a wallet that already holds a **live** grant — reachable only as the recovery from that pair's own half-landed failure — where the flow rotates it through the atomic handover described below (passing it as `activateGrant`'s `predecessor`, so the operation disables it rather than trying to activate beside it, which the registry refuses) and then commits separately: **three prompts, two transactions**, the extra rule-commit prompt reported as the `"commit"` step.
- `commitDsl({ aa, eoa, yaml, salt })` — **one prompt**: stages the sealed rule, re-derives the engine's echoed commitment locally, builds the `commitDsl` operation itself, has it sponsored, and signs and submits it.
- `activateGrant({ aa, eoa, perTxMax, salt, predecessor? })` — **two prompts**: signs a delegation grant (reading `ROOT_AUTHORITY` and the `DelegationManager`'s own EIP-712 domain from chain, not hardcoded), then signs the operation that publishes it. Pass `predecessor` — the whole signed struct of the grant being replaced — and the operation becomes the atomic handover `executeBatch([disableDelegation(old), activateGrant(new)])`, since the registry records the wallet's latest grant itself and refuses a successor while that one is still enabled. No engine round trip either way: the engine adopts the grant by folding the event.
- `revokeGrant({ aa, eoa, delegation })` — **one prompt**: the bare `disableDelegation` operation.
- `send({ aa, eoa, recipient, amount, token? })` — **one prompt**: a single-recipient transfer, native or ERC-20.
- `recover({ aa, eoa })` — **one prompt**, and the only non-EIP-712 one: a SIWE sign-in authorising a read of the wallet's own state back from the engine over the confidential channel. Returns the committed rule's plaintext and the active grant's struct — neither of which the chain carries — and throws unless the reply is signed by the `engineSigKey` the registry publishes, over a digest that also binds this request's nonce. The rule comes back as one tagged value (`state.dsl`) whose `status` a caller must read rather than infer: `"retired"` means the engine stopped executing for this wallet — the last document committed was one it could not run — so the text is returned to be put back, not because anything is firing. `null` is the third answer, and means only that this wallet has never committed a document at all.
- `getActivity(aa)` — `GET /api/wallets/:aa/activity`, the wallet's redemption history.
- `discoverAccounts(eoa)` — `GET /api/accounts/discover`, the accounts this EOA might use. Advisory: a suggestion authorizes nothing, and every action on one of these addresses is authorized by that account's own signers. The whole response is returned, because `completeness` separates "this is all of them" from "this is as far as one response got" — and that one field is read rather than cast: anything outside the three values the backend serialises (a stop reason added later, a missing field, a literal `null`) comes back as `UNRECOGNIZED_COMPLETENESS`, so no consumer can mistake it for an exhaustive list or for its own "no answer yet".
- `readSafeModuleGrant(safe)` / `enableSafeModule({ safe, avatar? })` / `disableSafeModule({ safe })` — the Safe leg's grant lifecycle. The two writes are **one prompt** each: the owner signs a `SafeTx` over the enable (or disable) batch and the backend relays it, adding no authority — the Safe checks its owners' signatures itself, and what the backend decides is only whether it pays.
- `commitDslFromSafe({ safe, yaml, salt, submit })` — the Safe leg's rule commit: **one prompt plus one self-funded transaction**, since committing is not a call the deployment funds. Staging is the same sealed relay every wallet uses; the owner signs the `execTransaction` and the caller's `submit` sends it, resolving only once it has landed.

**Several of these calls target backend behaviour the current backend no longer has** (the webapp's live suite is dormant meanwhile, `../webapp/AGENTS.md`): `onboard` drives the removed `onboard/{stage,sponsor,submit}` routes, `provisionWallet` gets the 1-of-1 Safe the backend now provisions rather than the wallet `predictWallet` names, `enableSafeModule`/`disableSafeModule` post the superseded module's batch to the removed `POST /api/safe/sponsor_exec`, and `revokeGrant` and `activateGrant`'s `predecessor` switch build a `disableDelegation` at the wallet that the backend's gates refuse, since they take it only at the canonical `DelegationManager`.

Each flow reports its prompts through an optional `onStep` callback (`"grant"` for a delegation signature, `"userop"` for an operation, plus onboarding's rotation-recovery-only `"commit"`) so a caller can render progress without guessing the order.

`config` takes a `publicClient` (one `readContract` method) and a `walletClient` (one `signTypedData` method) — narrow interfaces so a test can stub them without a real viem client or wallet. `addresses` names every contract an operation's calldata targets, since the client builds those operations itself.

Lower-level modules, each independently exported and independently tested, for a caller that needs less than the full orchestration:

- `dsl.ts` — `buildRoutingDsl(form)` generates the Routing rule's YAML; `dslUploadPayload`/`dslCommitment` build the sealed-upload preimage and the on-chain commitment.
- `seal.ts` — HPKE-seals a payload to the engine's X25519 key, under `dslSealInfo(network, aa)`'s account- and chain-bound domain tag; `channel.ts` — the request/response variant `/user/recover` rides on, which also exports the key its reply is sealed under.
- `recover.ts` — the read-back's wire types, plus `recoverResponseDigest` and `assertRecoverResponseSignedByEngine`: the engine's signature over its own reply, rebuilt and checked off-chain.
- `grant.ts` — `buildDelegation`, `delegationGrantHash`, `delegationTypedData`: constructs and hashes a delegation grant per the vendored Delegation Framework's EIP-712 layout.
- `abi.ts` — the contract fragments the operation builders encode against, transcribed from `core/contracts/src/`.
- `userop.ts` — the operation builders (`onboardOp`, `commitOp`, `activateGrantOp`, `revokeOp`, `sendOp`), `userOpTypedData` (the AA wallet signs its own hash, not `entryPoint.getUserOpHash`), and `assertSponsoredUnchanged`.
- `activity.ts` — `getActivity`, the thin fetch wrapper `client.ts`'s `getActivity` uses.
- `accounts.ts` — the account surface's wire types and fetch: discovery's suggestions and how complete the list is.
- `safe.ts` — the Safe leg's owner door: `safeModuleGrantLegs` / `safeModuleRevocationLegs`, the `MultiSend` packing they travel in, `safeTxTypedData` / `safeTxSigningHash`, and `execTransactionCalldata`.

## Cross-language test vectors

`test/vectors.json` is **generated by the Rust side, not hand-written** — it pins the DSL commitment, the ABI-encoded enforcer terms, the delegation grant hash, and the Safe leg's grant batch with the owner digest over it, each read out of the production code that computes it (`core/client/src/delegation.rs` for the terms, `core/client/src/safe.rs` for the Safe pair, `core/common` for the rest), and this package's tests assert byte-for-byte equality against it. Regenerate it whenever the Rust derivations change (a new caveat field, a different ABI encoding, a changed hash preimage):

```sh
cd core
UPDATE_VECTORS=1 cargo test -p anafi-client --test vectors
```

Never hand-edit `test/vectors.json` — the Rust test (`core/client/tests/vectors.rs`) is the authority for what "correct" means, and running it without `UPDATE_VECTORS` instead asserts the checked-in file is still up to date. It lives in `anafi-client` because that is the one crate that can import every derivation it freezes; a vector re-derived inside the test would pin nothing, since the real encoder could then change with every suite on both sides staying green.

The `/user/recover` reply's digest is frozen the same way but outside that file, since its authority is `core/engine/src/sign.rs`: Rust pins the canonical JSON and the digest over a fixed state, and `test/recover.test.ts` pins the same digest.

**The HPKE ciphertext is pinned on the opening leg only.** Sealing is checked for the envelope's shape and for being randomised per call, since a known-answer test over a ciphertext this package produced would need a fixed ephemeral key the sealing API deliberately does not accept. Opening needs none, so `test/seal.test.ts` decrypts the envelope the `dslSealEnvelope` entry carries — its recipient secret, its `xlayer-mainnet` tag — and the two implementations have to agree on the HPKE suite and on the envelope's exact bytes. `SealedEnvelope::to_bytes`'s length-prefixed framing is not pinned here, because nothing on this side parses it. The `info` the seal runs under has a vector of its own (`dslSealInfo`), because it is a derivation the two sides must agree on byte for byte: the tag prefix, the chain's canonical token, a `/`, and the owning account's 20 address bytes. It is pinned per network, since the token is inside the tag.

## Scripts

Both of these need a live `make dapp-up` stack (run from the repo root) and are excluded from every gate (`npm test`, `typecheck`, `build`):

- `npm run verify:onchain-typed-data` — cross-checks `userOpTypedData`'s output against a real deployed AA wallet's `getPackedUserOperationTypedDataHash`.
- `npm run repro:fold-cadence-race` — a minimal, self-contained repro of an engine fold/adoption-cadence race: on a fresh AA with exactly two DSL versions and no settling delay between commit/activate/revoke steps, a redemption can fire against the superseded version instead of the current one (see `frontend/webapp/e2e/routing.spec.ts`'s trailing comment for the full characterisation).

## Commands

```sh
npm install
npm test          # vitest
npm run typecheck  # tsc --noEmit
npm run build      # tsup -> dist/
```

`make frontend-check` from the repo root runs `typecheck` and `test` for this package, `frontend/mock-wallet`, and `frontend/webapp` (plus a `typecheck` pass over `frontend/webapp/e2e`), with no live stack required.

## Consumers

`frontend/webapp` (the only production consumer today) and `frontend/webapp/e2e` (the live Playwright test, via the same public surface).
