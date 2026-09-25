# @anafi/sdk

The shared TypeScript client for talking to an Anafi backend + engine from a browser. It is the wire layer `frontend/webapp` builds on (`frontend/AGENTS.md`'s "Shared code"), constructing the same delegation-grant hash, adapter-bound stage frame and `commitDsl` calldata, Safe adapter calls and owner digest, DSL commitment, chain-scoped seal tag and notification-email encodings the Rust side does, byte-for-byte against generated vectors — and the same HPKE envelope, whose ciphertext is checked for shape rather than against a vector (see "Cross-language test vectors").

## The client surface

`createAnafiClient(config)` returns an `AnafiClient` bound to one chain. It serves two account kinds, `df` (a Delegation Framework DeleGator) and `safe_module` (a Safe), each through a delegation adapter every write names explicitly:

- `readEngineEncKey()` — reads the engine's current X25519 public key from `AnafiRegistry` on chain.
- `predictSafe(eoa)` / `isWalletDeployed(aa)` — the owner's deterministic 1-of-1 Safe address, derived from the configured `SafeProxyFactory`'s own `proxyCreationCode`, the base singleton, and the `SafeToL2Setup` + `SafeL2` pair the initializer names, and whether anything is deployed at an address yet. The probe reads the code at the address and **throws where that read failed**, rather than answering `false`: "no code here" is a claim about the account, and a caller reads it as one that can have granted nothing.
- `readLiveDelegationAdapters()` / `readAccountAdapter(aa, kind)` — the configured `delegationAdapters` that `AnafiRegistry.delegationAdapters()` still lists, and the one of them that structurally serves an account of that kind (its runtime codehash, and its Safe singleton or ERC-1967 implementation, against the adapter's admitted sets), or `null`.
- `readDslCommitment(aa)` — the registry's commitment and version for the account, `null` before its first commit.
- `provisionWallet(eoa)` — `POST /api/wallets/provision` for a `safe_1of1`: deploys the owner's 1-of-1 Safe at its predicted address, idempotently, and arms nothing. `armSafe` calls it itself for a Safe with no code.
- `readActiveGrant(aa, adapter)` — the DF grant the adapter records as the account's latest activation, read back as its full struct from that block's `GrantActivated` log and re-hashed, or `null` when there is none or the canonical `DelegationManager` reports it disabled.
- `commitDsl({ aa, adapter, yaml, salt })` — **one prompt** on a DF account the live adapter serves: stages the sealed, adapter-bound rule, re-checks the engine's echoed adapter and commitment locally, builds the adapter-bound `commitDsl` operation itself, has it sponsored, and signs and submits it.
- `activateGrant({ aa, adapter, salt, predecessor? })` — **two prompts**: signs an empty-caveat delegation grant to the adapter (reading `ROOT_AUTHORITY` and the `DelegationManager`'s own EIP-712 domain from chain, not hardcoded), then signs the operation that publishes it through `AnafiDelegationAdapterDF.activateGrant`. Pass `predecessor` — the whole signed struct of the grant being replaced — and the operation becomes the atomic handover `executeBatch([disableDelegation(old), activateGrant(new)])`, since the adapter records the account's latest grant and refuses a successor while that one is still enabled. No engine round trip either way: the engine adopts the grant by folding the event.
- `revokeGrant({ aa, delegation })` — **one prompt**: a sponsored `disableDelegation` at the canonical `DelegationManager`. Sponsorship requires the DF adapter to remain live. After it is delisted, revoke with a self-funded call to `disableDelegation` at the canonical `DelegationManager` from the account itself.
- `send({ aa, recipient, amount, token? })` — **one prompt**: a sponsored single-recipient transfer from a DF account, native or ERC-20.
- `recover({ aa, eoa })` — **one prompt**: a SIWE sign-in authorising a read of the account's own state back from the engine over the confidential channel. Returns the committed rule's plaintext and the active grant's struct — neither of which the chain carries — plus the account's tenant lifecycle (`state.tenant`: `none`, `active` or `parked`, with the admitting adapter, `since_block` and the parked `reason`), reported whether or not a document is present; and throws unless the reply is signed by the `engineSigKey` the registry publishes, over a digest that also binds this request's nonce. The rule comes back as one tagged value (`state.dsl`) whose `status` a caller must read rather than infer: `"retired"` means the engine stopped executing for this account — the last document committed was one it could not run — so the text is returned to be put back, not because anything is firing. `null` is the third answer, and means only that this account has never committed a document at all.
- `requestNotificationEmailCode({ aa, adapter, email, eoa })` — **one prompt**: a SIWE sign-in whose statement names the canonical email and the wallet and whose sole resource binds the two (`urn:anafi:notification-email-code:<aa>:<keccak256(email)>`), expiring five minutes after it is issued, sealed with the email as typed under the `request_code` tag to `POST /api/wallets/:aa/notification_email/request_code`. The email is canonicalized first — trimmed, lowercased, ASCII only, with no whitespace or `<>,;"` inside — and an address with no canonical form is refused before any prompt. The opened reply carries the canonical email and an `outcome`: `code_issued` with the code token and whether SMTP accepted the mail, `already_verified`, `retry_after` with the seconds to wait, `mail_not_configured`, or `invalid_email`.
- `verifyNotificationEmailCode({ aa, codeToken, code })` — no prompt: seals the code token and the emailed six-digit code under the `verify_code` tag to `POST /api/wallets/:aa/notification_email/verify_code`. The outcome is `verified`, `wrong_code` with the attempts left, or `code_token_invalid`. Both email replies are read rather than cast, and a reply naming another wallet is refused.
- `getActivity(aa)` — `GET /api/wallets/:aa/activity`, the wallet's redemption history.
- `discoverAccounts(eoa)` — `GET /api/accounts/discover`, the accounts this EOA might use. Advisory: a suggestion authorizes nothing, and every action on one of these addresses is authorized by that account's own signers. The whole response is returned, because `completeness` separates "this is all of them" from "this is as far as one response got" — and that one field is read rather than cast: anything outside the three values the backend serialises (a stop reason added later, a missing field, a literal `null`) comes back as `UNRECOGNIZED_COMPLETENESS`, so no consumer can mistake it for an exhaustive list or for its own "no answer yet".
- `readSafeModuleEnabled(safe, adapter)` — whether the Safe has the adapter enabled as a module, which is the whole of a Safe's grant.
- `armSafe({ safe, eoa, adapter, yaml, salt })` — **one prompt**, a Safe's setup whether fresh or deployed: provisions a Safe with no code first (it must be `predictSafe(eoa)`), checks the adapter is live and admits the Safe and that `eoa` owns it alone (threshold 1), stages the rule, then has the owner sign one `SafeTx` — a `MultiSend` of `enableModule(adapter)` and the adapter-bound `commitDsl` while the adapter is not enabled yet, the commit alone once it is.
- `commitDslFromSafe({ safe, adapter, yaml, salt })` — **one prompt**: the same staged commit as a plain Safe call, refused unless the adapter is already enabled.
- `enableSafeModule({ safe, adapter })` / `disableSafeModule({ safe, adapter })` — **one prompt** each: the bare `enableModule`, or `disableModule(prev, adapter)` with `prev` read from the Safe's own module list. Sponsorship requires the Safe adapter to remain live. After it is delisted, revoke with a self-funded transaction that disables the module from the Safe itself, for example in its own wallet UI.

`recover` and `requestNotificationEmailCode` are the only personal-sign prompts, both EIP-4361 sign-ins rendered by `siwe.ts`; every other prompt is EIP-712 typed data.

Every Safe write is relayed through `POST /api/wallets/:aa/safe/sponsor_exec`, which adds no authority: the Safe checks its owner's signature itself, and what the backend decides is only whether it pays.

`commitDsl`, `activateGrant`, `armSafe` and `commitDslFromSafe` report their prompts through an optional `onStep` callback — `"grant"` for a delegation signature and `"userop"` for a DF operation, `"safe"` for a Safe owner's `SafeTx` — so a caller can render progress without guessing the order; a callback that throws is logged and the flow continues.

`commitDsl`, `armSafe` and `commitDslFromSafe` stage the rule first, and an engine refusal of the document surfaces as an `Error` whose message begins `the engine refused the document:` followed by the engine's own reason. A document whose `global.notification_email` is not this wallet's verified inbox is refused the same way but thrown as `NotificationEmailNotVerifiedError`, so a caller can route the owner to email verification with `instanceof` rather than by matching the message.

`config` names the chain (`chainId` and its `network` token, checked against each other), the `backendUrl`, the framework `addresses` operations target (`AnafiRegistry`, `AnafiDslRegistry`, `EntryPoint`, the paymaster, and optionally the Safe release a provisioned Safe comes from: the base and `SafeL2` singletons, `SafeToL2Setup`, the proxy factory and `MultiSend`), and `delegationAdapters` — this chain's configured Safe adapter and DF adapter with its canonical `DelegationManager`. A write naming an adapter outside that table is refused; arming and committing also require the registry to list it live. `siweDomain` is the authority the engine-bound sign-ins name, defaulting to `window.location.host`; the engine refuses a sign-in for any domain but its configured one. `publicClient` (`readContract`, `getCode`, `getStorageAt`, `getBlockNumber`, `getLogs`) and `walletClient` (`signTypedData`, `signMessage`) are narrow interfaces so a test can stub them without a real viem client or wallet.

Lower-level modules, each independently exported and independently tested, for a caller that needs less than the full orchestration:

- `dsl.ts` — `buildRoutingDsl(form)` generates the Routing rule's YAML; `dslStagePayload(adapter, salt, yaml)` builds the sealed bare stage frame `0x00 ‖ adapter ‖ salt ‖ yaml` around `dslUploadPayload`'s `salt ‖ yaml`, and `dslCommitment` the on-chain commitment, which the adapter does not enter.
- `seal.ts` — HPKE-seals a payload to the engine's X25519 key, under `dslSealInfo(network, aa)`'s account- and chain-bound domain tag; `channel.ts` — the request/response variant `/user/recover` and both notification-email routes ride on, which also exports the key its reply is sealed under.
- `recover.ts` — the read-back's wire types, the tenant lifecycle's among them (`TenantStatus`, `ParkedReason`), plus `recoverResponseDigest` and `assertRecoverResponseSignedByEngine`: the engine's signature over its own reply, rebuilt and checked off-chain.
- `siwe.ts` — `renderSiweMessage`, the one EIP-4361 template every sign-in here renders through, line for line `core/client/src/siwe.rs`'s.
- `notificationEmail.ts` — the notification-email wire contract: `canonicalNotificationEmail`, `notificationEmailCodeResourceUri`, `notificationEmailSealInfo(route, network, aa)` (purpose-, chain- and wallet-bound, one tag per route, so a request sealed for one route does not open as the other), `notificationEmailCodeSiweMessage`, the reply types with their readers, and `NotificationEmailNotVerifiedError`, the staging refusal for a document naming an email the wallet has not verified.
- `grant.ts` — `buildDelegation` (the adapter as delegate, an empty caveat list), `delegationGrantHash`, `delegationTypedData`: constructs and hashes a delegation grant per the vendored Delegation Framework's EIP-712 layout.
- `adapters.ts` — the `DelegationAdapters` config type, `readLiveConfiguredAdapters` (the configured table intersected with the registry's live list), and structural classification: `accountMatchesSafeAdapter`, `accountMatchesDfAdapter`, `readClassifiedAccountAdapter`.
- `abi.ts` — the contract fragments the operation builders encode against, transcribed from `core/contracts/src/`.
- `userop.ts` — the DF operation builders (`commitOp`, `activateGrantOp`, `switchGrantOp`, `revokeOp`, `sendOp`), the same legs as `wallet_sendCalls` records (`buildDfGrantAndCommitCalls`, `buildDfRevokeCall`), `userOpTypedData` (the DeleGator signs its own hash, not `entryPoint.getUserOpHash`), and `assertSponsoredUnchanged`.
- `activity.ts` — `getActivity`, the thin fetch wrapper `client.ts`'s `getActivity` uses.
- `accounts.ts` — the account surface's wire types and fetch: discovery's suggestions and how complete the list is.
- `safe.ts` — the Safe leg's owner door: `predictSafeAddress` (over `safeSetupInitializer` and `safeSaltNonce`; the initializer delegatecalls `SafeToL2Setup.setupToL2`, so a provisioned Safe runs `SafeL2` on every chain but chain id 1), the adapter legs (`buildSafeEnableModuleLeg`, `buildSafeDisableModuleLeg`, `buildSafeDslCommitLeg`), `buildSafeCallTransaction` / `buildSafeBatchTransaction` with the `MultiSend` packing, `previousSafeModule`, `safeTxTypedData` / `safeTxSigningHash`, and `execTransactionCalldata`.

## Cross-language test vectors

`test/vectors.json` is **generated by the Rust side, not hand-written** — it pins the DSL commitment, the adapter-bound stage frame and `commitDsl` calldata, the empty-caveat grant hash, the Safe's `enableModule` and `disableModule` calls and its enable-plus-commit `MultiSend` batch with the owner digest over it, each network's chain id and seal tag, and a captured seal envelope, each read out of the production code that computes it (`core/client/src/delegation.rs` for the grant, `core/client/src/userop.rs` for the commit call, `core/client/src/safe.rs` for the Safe calls, `core/common` for the rest), and this package's tests assert byte-for-byte equality against it. Regenerate it whenever the Rust derivations change (a new frame field, a different ABI encoding, a changed hash preimage):

```sh
cd core
UPDATE_VECTORS=1 cargo test -p anafi-client --test vectors
```

Never hand-edit `test/vectors.json` — the Rust test (`core/client/tests/vectors.rs`) is the authority for what "correct" means, and running it without `UPDATE_VECTORS` instead asserts the checked-in file is still up to date. It lives in `anafi-client` because that is the one crate that can import every derivation it freezes; a vector re-derived inside the test would pin nothing, since the real encoder could then change with every suite on both sides staying green.

The `/user/recover` reply's digest is frozen the same way but outside that file, since its authority is `core/engine/src/sign.rs`: Rust pins the canonical JSON and the digest over a fixed state, and `test/recover.test.ts` pins the same digest.

The notification-email encodings are frozen outside that file as well, as literals mirroring `core/common/src/notification_email.rs`'s own tests, which assert the production functions: the canonical-email example, the code resource URI, both routes' seal tags, and each reply's serde JSON. `test/notificationEmail.test.ts` asserts the same literals against this package's functions, so a change to either encoder reds the test on its own side. The sign-in text is pinned against the statement and sole resource `NotificationEmailCodeSignIn` renders (`core/client/src/siwe.rs`).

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
