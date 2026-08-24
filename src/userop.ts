import { concat, encodeAbiParameters, encodeFunctionData, pad, parseAbiParameters, toHex } from "viem";
import { ANAFI_DSL_REGISTRY_ABI, ANAFI_REGISTRY_ABI, ANAFI_WALLET_FACTORY_ABI, ERC20_ABI, MULTISIG_DELEGATOR_ABI } from "./abi";
import type { DelegationWire } from "./grant";
import type { Hex } from "./types";

/**
 * Unpacked ERC-4337 v0.7 UserOperation, exactly the wire shape the routes
 * serve (`core/client/src/userop.rs`'s `UserOpV07`): camelCase keys, every
 * numeric and byte field a `0x` hex string.
 */
export interface UserOpV07 {
  sender: Hex;
  nonce: Hex;
  factory?: Hex;
  factoryData?: Hex;
  callData: Hex;
  callGasLimit: Hex;
  verificationGasLimit: Hex;
  preVerificationGas: Hex;
  maxFeePerGas: Hex;
  maxPriorityFeePerGas: Hex;
  paymaster?: Hex;
  paymasterVerificationGasLimit?: Hex;
  paymasterPostOpGasLimit?: Hex;
  paymasterData?: Hex;
  signature: Hex;
}

/** The packed form the wallet's EIP-712 typehash is defined over. */
export interface PackedUserOp {
  sender: Hex;
  nonce: Hex;
  initCode: Hex;
  callData: Hex;
  accountGasLimits: Hex;
  preVerificationGas: Hex;
  gasFees: Hex;
  paymasterAndData: Hex;
  signature: Hex;
}

/**
 * The gas profile every op this SDK builds carries, mirroring the constants in
 * `core/client/src/userop.rs` one for one.
 *
 * Fixed rather than estimated, exactly as the Rust builders are — and the
 * numbers here are the ones the operation is executed under, not an opening
 * bid: `sponsor` fills the paymaster tail and touches nothing else, and
 * {@link assertSponsoredUnchanged} pins every number below against the op that
 * was sent. So a profile that is too tight is a failed operation rather than
 * something the backend quietly corrects.
 */
export const GAS_PROFILE = {
  /** Account execution phase, one inner call. */
  callGasLimit: 500_000n,
  /** Account execution phase for a batched op — two inner calls need more. */
  batchCallGasLimit: 800_000n,
  /** The account's `validateUserOp`. */
  verificationGasLimit: 500_000n,
  /**
   * The validation phase of an **onboard** op, which is the only one whose
   * validation also deploys its sender: in ERC-4337 v0.7 the `initCode`
   * factory call is metered out of `verificationGasLimit` alongside
   * `validateUserOp`, so the wallet's whole construction — proxy,
   * implementation wiring and signer initialization — comes out of this
   * number rather than out of `callGasLimit`. Kept apart from
   * {@link GAS_PROFILE.verificationGasLimit} so the headroom onboarding needs
   * never silently inflates what every other flow asks the paymaster to
   * reserve.
   */
  onboardVerificationGasLimit: 1_000_000n,
  /** Calldata + EntryPoint overhead it cannot meter on-chain. */
  preVerificationGas: 100_000n,
  maxFeePerGas: 2_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
  /** The paymaster's `validatePaymasterUserOp`. */
  paymasterVerificationGasLimit: 200_000n,
  /** The paymaster's `postOp`. */
  paymasterPostOpGasLimit: 50_000n,
} as const;

/**
 * The shared op skeleton: sender + nonce + calldata + the gas profile, with a
 * paymaster (every API flow) or without one (`null` — the self-funded direct
 * calls). Leaves `paymasterData` and `signature` empty for the sponsor and
 * account-sign steps, which is precisely the shape `.../sponsor` expects
 * (`core/client/src/api.rs`'s `SponsorOpReq`).
 *
 * `paymaster` is a required parameter rather than an optional one so no call
 * site can forget it and silently produce an op the wallet cannot pay for: an
 * Anafi wallet holds no native coin by design, so an unsponsored API flow is a
 * dead end, not a fallback (`core/client/src/userop.rs`'s builder note).
 */
export function baseOp(params: { sender: Hex; nonce: bigint; callData: Hex; paymaster: Hex | null; callGasLimit: bigint }): UserOpV07 {
  const sponsored = params.paymaster !== null;
  return {
    sender: params.sender,
    nonce: toHex(params.nonce),
    callData: params.callData,
    callGasLimit: toHex(params.callGasLimit),
    verificationGasLimit: toHex(GAS_PROFILE.verificationGasLimit),
    preVerificationGas: toHex(GAS_PROFILE.preVerificationGas),
    maxFeePerGas: toHex(GAS_PROFILE.maxFeePerGas),
    maxPriorityFeePerGas: toHex(GAS_PROFILE.maxPriorityFeePerGas),
    ...(sponsored
      ? {
          paymaster: params.paymaster as Hex,
          paymasterVerificationGasLimit: toHex(GAS_PROFILE.paymasterVerificationGasLimit),
          paymasterPostOpGasLimit: toHex(GAS_PROFILE.paymasterPostOpGasLimit),
        }
      : {}),
    paymasterData: "0x",
    signature: "0x",
  };
}

/** ERC-7579 `CALLTYPE_SINGLE`: an all-zero mode word. */
const MODE_SINGLE: Hex = pad("0x00", { size: 32 });
/** ERC-7579 `CALLTYPE_BATCH`: `0x01` in the most-significant byte. */
const MODE_BATCH: Hex = pad("0x01", { size: 32, dir: "right" });

/**
 * Wrap one call in the wallet's ERC-7579 `execute`: the execution calldata is
 * the *packed* `target(20) ‖ value(32 BE) ‖ inner`, not an ABI-encoded tuple.
 *
 * `value` is a parameter rather than a hardcoded zero because a native transfer
 * is exactly a call with value and no inner calldata; every other op shape this
 * SDK builds passes `0n`.
 */
export function executeSingle(target: Hex, value: bigint, inner: Hex): Hex {
  return encodeFunctionData({
    abi: MULTISIG_DELEGATOR_ABI,
    functionName: "execute",
    args: [MODE_SINGLE, concat([target, pad(toHex(value), { size: 32 }), inner])],
  });
}

/** One leg of a batched execution — the ERC-7579 `Execution` struct. */
export interface Execution {
  target: Hex;
  value: bigint;
  callData: Hex;
}

/**
 * Wrap several calls in the wallet's batch-mode `execute`. Unlike the single
 * form, the execution calldata here *is* ABI-encoded (`Execution[]`), which is
 * why the two cannot share an encoder.
 */
export function executeBatch(executions: readonly Execution[]): Hex {
  const encoded = encodeAbiParameters(parseAbiParameters("(address target, uint256 value, bytes callData)[]"), [
    executions.map((e) => ({ target: e.target, value: e.value, callData: e.callData })),
  ]);
  return encodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, functionName: "execute", args: [MODE_BATCH, encoded] });
}

/** The `Delegation` struct as viem's ABI encoder wants it (a plain object with
 * the Solidity field names), dropping nothing — unlike the EIP-712 view in
 * `grant.ts`, the ABI form carries `args` and `signature`. */
function delegationArg(d: DelegationWire) {
  return {
    delegate: d.delegate,
    delegator: d.delegator,
    authority: d.authority,
    caveats: d.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms, args: c.args })),
    salt: d.salt,
    signature: d.signature,
  };
}

/** `activateGrant(delegation, predecessorGrantHash)` calldata. */
export function activateGrantCalldata(delegation: DelegationWire, predecessorGrantHash: Hex): Hex {
  return encodeFunctionData({
    abi: ANAFI_REGISTRY_ABI,
    functionName: "activateGrant",
    args: [delegationArg(delegation), predecessorGrantHash],
  });
}

/** `commitDsl(hash, validUntil, engineSig)` calldata. `validUntil` must be the
 * exact deadline folded into `engineSig`'s digest — a different one fails the
 * on-chain signature check, not merely the time check. */
export function commitDslCalldata(commitment: Hex, validUntil: bigint, engineSig: Hex): Hex {
  return encodeFunctionData({ abi: ANAFI_DSL_REGISTRY_ABI, functionName: "commitDsl", args: [commitment, validUntil, engineSig] });
}

/**
 * Unsigned `execute(commitDsl(...))` op — the whole of the `update_dsl` flow's
 * on-chain half, and the one signature that flow asks for.
 */
export function commitOp(params: { aa: Hex; nonce: bigint; dslRegistry: Hex; paymaster: Hex; commitment: Hex; validUntil: bigint; engineSig: Hex }): UserOpV07 {
  return baseOp({
    sender: params.aa,
    nonce: params.nonce,
    callData: executeSingle(params.dslRegistry, 0n, commitDslCalldata(params.commitment, params.validUntil, params.engineSig)),
    paymaster: params.paymaster,
    callGasLimit: GAS_PROFILE.callGasLimit,
  });
}

/**
 * Unsigned `execute(activateGrant(delegation, predecessor))` op.
 *
 * `predecessorGrantHash` is `0x00…00` for a first grant (or one resumed after a
 * revoke) and the outgoing grant's hash for a handover; the registry enforces
 * that the named predecessor is already disabled.
 */
export function activateGrantOp(params: { aa: Hex; nonce: bigint; anafiRegistry: Hex; paymaster: Hex; delegation: DelegationWire; predecessorGrantHash: Hex }): UserOpV07 {
  return baseOp({
    sender: params.aa,
    nonce: params.nonce,
    callData: executeSingle(params.anafiRegistry, 0n, activateGrantCalldata(params.delegation, params.predecessorGrantHash)),
    paymaster: params.paymaster,
    callGasLimit: GAS_PROFILE.callGasLimit,
  });
}

/**
 * Unsigned batched grant-**switch** op:
 * `executeBatch([disableDelegation(old), activateGrant(new, oldHash)])`.
 *
 * This is what makes rotating a grant a single atomic transaction rather than
 * a revoke followed by an activation: `activateGrant` refuses a successor
 * whose named predecessor is still enabled, so the disable has to land first —
 * and doing it in the same operation leaves no window in which the wallet has
 * no grant at all. Both legs go through the wallet: `disableDelegation` targets
 * the wallet itself (its own `onlyEntryPointOrSelf` entry point), the
 * activation targets the registry, and the order is what the backend's
 * `validate_switch_batch` expects.
 */
export function switchGrantOp(params: {
  aa: Hex;
  nonce: bigint;
  anafiRegistry: Hex;
  paymaster: Hex;
  oldDelegation: DelegationWire;
  newDelegation: DelegationWire;
  predecessorGrantHash: Hex;
}): UserOpV07 {
  const callData = executeBatch([
    {
      target: params.aa,
      value: 0n,
      callData: encodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, functionName: "disableDelegation", args: [delegationArg(params.oldDelegation)] }),
    },
    { target: params.anafiRegistry, value: 0n, callData: activateGrantCalldata(params.newDelegation, params.predecessorGrantHash) },
  ]);
  return baseOp({ sender: params.aa, nonce: params.nonce, callData, paymaster: params.paymaster, callGasLimit: GAS_PROFILE.batchCallGasLimit });
}

/**
 * Unsigned bare `disableDelegation(delegation)` op — deliberately **not**
 * `execute`-wrapped: the wallet exposes `disableDelegation` as its own
 * `onlyEntryPointOrSelf` entry point (`DeleGatorCore.sol:364`), so the op calls
 * the wallet directly.
 */
export function revokeOp(params: { aa: Hex; nonce: bigint; paymaster: Hex; delegation: DelegationWire }): UserOpV07 {
  return baseOp({
    sender: params.aa,
    nonce: params.nonce,
    callData: encodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, functionName: "disableDelegation", args: [delegationArg(params.delegation)] }),
    paymaster: params.paymaster,
    callGasLimit: GAS_PROFILE.callGasLimit,
  });
}

/**
 * Unsigned single-recipient transfer op: `target` is the recipient itself for a
 * native send (empty `inner`, `value = amount`) or the token contract for an
 * ERC-20 one (`inner = transfer(...)`, `value = 0`).
 */
export function sendOp(params: { aa: Hex; nonce: bigint; paymaster: Hex; target: Hex; value: bigint; inner: Hex }): UserOpV07 {
  return baseOp({
    sender: params.aa,
    nonce: params.nonce,
    callData: executeSingle(params.target, params.value, params.inner),
    paymaster: params.paymaster,
    callGasLimit: GAS_PROFILE.callGasLimit,
  });
}

/** `transfer(recipient, amount)` calldata, for {@link sendOp}'s ERC-20 form. */
export function erc20TransferCalldata(recipient: Hex, amount: bigint): Hex {
  return encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [recipient, amount] });
}

/**
 * Unsigned onboard op: `initCode = walletFactory ‖ deploy(eoa)` batched with
 * `executeBatch([activateGrant(...), commitDsl(...)])` — deploy, first
 * grant, and first DSL commit under one account signature.
 *
 * The leg order is load-bearing: the backend's `validate_onboard_calldata`
 * expects activate-then-commit, and matching it here is what lets `.../sponsor`
 * recognise the op as an onboard rather than refusing it. Only the DSL leg
 * carries an attestation; the grant leg needs none, because the engine learns
 * that grant by folding the `GrantActivated` event this very op emits.
 *
 * The `initCode` is optional for the same reason the backend's gate makes it
 * optional: a wallet that was provisioned separately still has no grant and no
 * rule, and there is no reason to make it pay an extra transaction and an extra
 * signature to get them.
 */
export function onboardOp(params: {
  aa: Hex;
  nonce: bigint;
  /** The factory and the EOA to deploy for — omit both when the wallet already
   * exists, which drops the `initCode` and leaves the batch untouched. An
   * already-deployed wallet cannot deploy a second time, but it can still be
   * onboarded: onboarding is the first grant plus the first rule, not the
   * deploy. */
  deploy?: { walletFactory: Hex; userEoa: Hex };
  anafiRegistry: Hex;
  dslRegistry: Hex;
  paymaster: Hex;
  delegation: DelegationWire;
  dslCommitment: Hex;
  dslValidUntil: bigint;
  dslEngineSig: Hex;
}): UserOpV07 {
  const callData = executeBatch([
    { target: params.anafiRegistry, value: 0n, callData: activateGrantCalldata(params.delegation, pad("0x00", { size: 32 })) },
    { target: params.dslRegistry, value: 0n, callData: commitDslCalldata(params.dslCommitment, params.dslValidUntil, params.dslEngineSig) },
  ]);
  const op = baseOp({
    sender: params.aa,
    nonce: params.nonce,
    callData,
    paymaster: params.paymaster,
    callGasLimit: GAS_PROFILE.batchCallGasLimit,
  });
  if (params.deploy) {
    op.factory = params.deploy.walletFactory;
    op.factoryData = encodeFunctionData({ abi: ANAFI_WALLET_FACTORY_ABI, functionName: "deploy", args: [params.deploy.userEoa] });
    // The deploy is metered inside the validation phase, not the execution one
    // — see `GAS_PROFILE.onboardVerificationGasLimit`. Raised only on the
    // branch that actually deploys: an already-deployed wallet's onboard batch
    // constructs nothing.
    op.verificationGasLimit = toHex(GAS_PROFILE.onboardVerificationGasLimit);
  }
  return op;
}

/** Two uint128s into one bytes32: `high ‖ low`. */
function packPair(high: Hex, low: Hex): Hex {
  return concat([pad(high, { size: 16 }), pad(low, { size: 16 })]);
}

/**
 * Pack a v0.7 op, mirroring `core/client/src/userop.rs`'s `pack_user_op` field
 * for field.
 *
 * The two orderings are the easy things to invert: `accountGasLimits` is
 * verification-then-call, and `gasFees` is priority-then-max.
 */
export function packUserOp(op: UserOpV07): PackedUserOp {
  const initCode: Hex = op.factory ? concat([op.factory, op.factoryData ?? "0x"]) : "0x";

  const paymasterAndData: Hex = op.paymaster
    ? concat([op.paymaster, pad(op.paymasterVerificationGasLimit ?? "0x0", { size: 16 }), pad(op.paymasterPostOpGasLimit ?? "0x0", { size: 16 }), op.paymasterData ?? "0x"])
    : "0x";

  return {
    sender: op.sender,
    nonce: op.nonce,
    initCode,
    callData: op.callData,
    accountGasLimits: packPair(op.verificationGasLimit, op.callGasLimit),
    preVerificationGas: op.preVerificationGas,
    gasFees: packPair(op.maxPriorityFeePerGas, op.maxFeePerGas),
    paymasterAndData,
    signature: op.signature,
  };
}

/**
 * The wallet's own EIP-712 type, verbatim from `DeleGatorCore.sol:53`. Field
 * order is part of the typehash — do not reorder.
 */
export const PACKED_USER_OP_TYPES = {
  PackedUserOperation: [
    { name: "sender", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "initCode", type: "bytes" },
    { name: "callData", type: "bytes" },
    { name: "accountGasLimits", type: "bytes32" },
    { name: "preVerificationGas", type: "uint256" },
    { name: "gasFees", type: "bytes32" },
    { name: "paymasterAndData", type: "bytes" },
    { name: "entryPoint", type: "address" },
  ],
} as const;

export interface WalletDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: Hex;
}

/**
 * The wallet's EIP-712 domain, constructed rather than read from chain.
 *
 * Needed for exactly one flow: onboarding signs an op whose `sender` does not
 * exist yet, so `eip712Domain()` cannot be called on it. The values come from
 * `MultiSigDeleGator`'s own `EIP712("MultiSigDeleGator", "1")` constructor, and
 * `verifyingContract` is the wallet's predicted CREATE2 address — which is what
 * the wallet will report once the op's own `initCode` has deployed it.
 *
 * Every other flow reads the domain off the deployed wallet instead
 * (`client.ts`'s `readWalletDomain`); a hardcoded domain is only safe here
 * because there is nothing on-chain to read and the op deploys the very
 * contract whose domain it names.
 */
export function predeployWalletDomain(aa: Hex, chainId: number): WalletDomain {
  return { name: "MultiSigDeleGator", version: "1", chainId, verifyingContract: aa };
}

/**
 * The typed data the user signs for a UserOp.
 *
 * The Rust testkit reads `getPackedUserOperationTypedDataHash` and signs the
 * returned hash directly; MetaMask and WalletConnect both refuse a raw hash, so
 * the struct is rebuilt here and the wallet derives the digest itself. The two
 * agree because that view function is just
 * `keccak256(0x1901 ‖ domainSeparator ‖ structHash)` (`DeleGatorCore.sol:466`).
 *
 * `entryPoint` is a required argument, not a defaulted one: it is part of the
 * signed struct (`DeleGatorCore.sol:53`), and the EntryPoint address varies
 * across chains and mock deployments used in tests. A default of the zero
 * address would silently produce a well-formed signature the contract rejects
 * — exactly the failure mode this whole module exists to avoid. Callers must
 * pass the address of the `EntryPoint` the wallet was deployed against.
 */
export function userOpTypedData(op: UserOpV07, domain: WalletDomain, entryPoint: Hex) {
  const packed = packUserOp(op);
  return {
    domain,
    types: PACKED_USER_OP_TYPES,
    primaryType: "PackedUserOperation" as const,
    message: {
      sender: packed.sender,
      nonce: BigInt(packed.nonce),
      initCode: packed.initCode,
      callData: packed.callData,
      accountGasLimits: packed.accountGasLimits,
      preVerificationGas: BigInt(packed.preVerificationGas),
      gasFees: packed.gasFees,
      paymasterAndData: packed.paymasterAndData,
      entryPoint,
    },
  };
}

/**
 * How {@link assertSponsoredUnchanged} compares one {@link UserOpV07} field.
 *
 * - `bytes` — a hex-encoded byte string (an address, calldata, a signature),
 *   compared case-insensitively, because case carries no meaning in a hex
 *   string and the round trip really does change it: an address in packed calldata
 *   keeps whatever case the caller's config spelled it in (viem's `concat` does
 *   not normalise), while the backend hands the same bytes back through Rust's
 *   lowercase hex. A literal string comparison rejects that as a substituted
 *   call.
 * - `quantity` — a number, compared by value rather than by spelling, because
 *   the round trip re-renders it: viem writes a minimal hex quantity, Rust's
 *   `U256` writes its own, and a leading zero nibble surviving one encoder and
 *   not the other is the same number. A byte comparison would reject an honest
 *   sponsor over an encoding difference that carries no meaning.
 * - `sponsorFills` — the one field a sponsor is entitled to write. It is left
 *   out of the sweep and checked directionally instead.
 */
type SponsoredOpFieldComparison = "bytes" | "quantity" | "sponsorFills";

/**
 * How every field of a returned op is compared against the op that was sent.
 *
 * A `Record` keyed on `keyof UserOpV07`, not a list of field names: a field
 * added to the wire type without an entry here is a compile error, so it cannot
 * be silently exempt from {@link assertSponsoredUnchanged}. Keep it exhaustive
 * — a guard that enumerates what to compare is permissive by default, and the
 * point of this map is that the enumeration is checked.
 */
const SPONSORED_OP_FIELD_COMPARISONS: Record<keyof UserOpV07, SponsoredOpFieldComparison> = {
  sender: "bytes",
  nonce: "quantity",
  factory: "bytes",
  factoryData: "bytes",
  callData: "bytes",
  callGasLimit: "quantity",
  verificationGasLimit: "quantity",
  preVerificationGas: "quantity",
  maxFeePerGas: "quantity",
  maxPriorityFeePerGas: "quantity",
  paymaster: "bytes",
  paymasterVerificationGasLimit: "quantity",
  paymasterPostOpGasLimit: "quantity",
  paymasterData: "sponsorFills",
  signature: "bytes",
};

/**
 * Whether `field` differs between the op that was sent and the one that came
 * back, under the comparison that field is declared with.
 */
function sponsoredOpFieldChanged(before: UserOpV07, after: UserOpV07, field: keyof UserOpV07, comparison: SponsoredOpFieldComparison): boolean {
  switch (comparison) {
    // The sponsor's own field: never a change here, and checked directionally
    // in `assertSponsoredUnchanged` instead.
    case "sponsorFills":
      return false;
    case "bytes":
      return (before[field] ?? "0x").toLowerCase() !== (after[field] ?? "0x").toLowerCase();
    case "quantity":
      return BigInt(before[field] ?? "0x0") !== BigInt(after[field] ?? "0x0");
  }
}

/**
 * Assert the sponsor returned the op the client built, changed only where a
 * sponsor legitimately may change it: it fills `paymasterData` and nothing
 * else.
 *
 * The client is about to sign whatever comes back, so anything the backend can
 * alter is an effect the user never chose — this check is what keeps the
 * backend a co-signer rather than a party that can substitute a call.
 *
 * **What is pinned is every field {@link UserOpV07} has except `paymasterData`,
 * and it must stay that way.** The comparison is driven by
 * {@link SPONSORED_OP_FIELD_COMPARISONS}, whose exhaustiveness the compiler
 * checks, so a field added to the wire type is pinned as soon as it is declared
 * rather than whenever someone remembers to extend a list. This mirrors the
 * Rust reference client's `check_sponsor_changed_only_the_paymaster_data`
 * (`core/client/src/validate.rs`), which gets the same coverage from comparing
 * the two ops as whole structs.
 *
 * Two conditions the sweep cannot express are checked alongside it.
 * `paymasterData` must go from empty to non-empty — a sponsor that filled
 * nothing has sponsored nothing, and the op the client would sign is one the
 * paymaster never agreed to fund. And the payer is checked against the
 * paymaster the client *expected*, not merely against the one it sent, so a
 * backend cannot route sponsorship through a contract of its own choosing.
 *
 * **`callGasLimit` is pinned, and must stay pinned.** A lowered one is not a
 * refusal: validation still passes, so the operation lands, the account's
 * execution runs out of gas, the EntryPoint records the operation as failed,
 * the nonce is consumed, and the only thing a client can report is an inner
 * revert — indistinguishable from a call the contract genuinely rejected.
 * Applied to every operation it is a silent censor of commits, activations and
 * revocations alike, wearing the chain's own answer.
 */
export function assertSponsoredUnchanged(before: UserOpV07, after: UserOpV07, expectedPaymaster: Hex): void {
  // Ahead of the sweep, so a substituted payer is reported as the wrong
  // paymaster rather than as a field that merely moved.
  if ((after.paymaster ?? "").toLowerCase() !== expectedPaymaster.toLowerCase()) {
    throw new Error(`sponsor returned an op payable by ${String(after.paymaster)}, not the expected paymaster ${expectedPaymaster}`);
  }
  for (const [field, comparison] of Object.entries(SPONSORED_OP_FIELD_COMPARISONS) as [keyof UserOpV07, SponsoredOpFieldComparison][]) {
    if (sponsoredOpFieldChanged(before, after, field, comparison)) {
      throw new Error(`sponsor changed \`${field}\`: sent ${String(before[field])}, got back ${String(after[field])}`);
    }
  }
  if ((before.paymasterData ?? "0x") !== "0x" || (after.paymasterData ?? "0x") === "0x") {
    throw new Error(`sponsor must fill \`paymasterData\` and nothing else: sent ${String(before.paymasterData)}, got back ${String(after.paymasterData)}`);
  }
}
