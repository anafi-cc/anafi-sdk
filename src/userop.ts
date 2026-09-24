import { concat, encodeAbiParameters, encodeFunctionData, pad, parseAbiParameters, parseGwei, toHex } from "viem";
import { ANAFI_DF_ADAPTER_ABI, ANAFI_DSL_REGISTRY_ABI, DELEGATION_MANAGER_ABI, ERC20_ABI, MULTISIG_DELEGATOR_ABI } from "./abi";
import type { DelegationWire } from "./grant";
import type { Hex, Network } from "./types";

/** Unpacked ERC-4337 v0.7 UserOperation wire shape. */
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

/** Packed ERC-4337 operation used in the DeleGator EIP-712 message. */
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

/** Fixed gas profile shared with the Rust operation builders. */
export const GAS_PROFILE = {
  callGasLimit: 500_000n,
  batchCallGasLimit: 800_000n,
  verificationGasLimit: 500_000n,
  preVerificationGas: 100_000n,
  paymasterVerificationGasLimit: 200_000n,
  paymasterPostOpGasLimit: 50_000n,
} as const;

/**
 * The two EIP-1559 fee fields an op carries on one chain: a ceiling and a tip,
 * in wei.
 *
 * The EntryPoint charges an op `min(maxFeePerGas, maxPriorityFeePerGas +
 * block.basefee)` per gas, so a tip near what the chain's transactions really
 * pay, under a ceiling well above its base fee, makes that charge track the
 * real price with nothing to quote or refresh. The ceiling also sizes the
 * prefund the EntryPoint holds during validation, which the paymaster must
 * have on deposit. The two must differ: equal, the EntryPoint bills the
 * ceiling flat.
 */
export interface UserOpFeeCaps {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/** The caps every op has carried so far: sized for X Layer, whose base fee is
 * a small fraction of a gwei, and inert on the local devnet. */
const LOW_BASE_FEE_CAPS: UserOpFeeCaps = { maxFeePerGas: parseGwei("2"), maxPriorityFeePerGas: parseGwei("1") };

/** Polygon PoS: a base fee in the hundreds of gwei and an enforced minimum tip
 * in the tens, so a thousand-gwei ceiling over the tip its transactions carry. */
const POLYGON_FEE_CAPS: UserOpFeeCaps = { maxFeePerGas: parseGwei("1000"), maxPriorityFeePerGas: parseGwei("30") };

/** Amoy: the same enforced minimum tip over a base fee of a few wei, so a tenth
 * of mainnet's ceiling keeps an onboard op's prefund within a faucet's reach. */
const AMOY_FEE_CAPS: UserOpFeeCaps = { maxFeePerGas: parseGwei("100"), maxPriorityFeePerGas: parseGwei("30") };

/**
 * Each chain's fee caps, mirroring `UserOpFeeCaps::for_network`
 * (`core/client/src/userop.rs`) and pinned against it by `test/vectors.json`'s
 * `userOpMaxFeePerGasWei` / `userOpMaxPriorityFeePerGasWei` entries.
 *
 * The client chooses these, never the backend: both fields are inside what the
 * user signs, and {@link assertSponsoredUnchanged} refuses a sponsored op whose
 * fees came back changed.
 */
export const USER_OP_FEE_CAPS: Record<Network, UserOpFeeCaps> = {
  anvil: LOW_BASE_FEE_CAPS,
  "ethereum-sepolia": LOW_BASE_FEE_CAPS,
  "ethereum-mainnet": LOW_BASE_FEE_CAPS,
  "xlayer-mainnet": LOW_BASE_FEE_CAPS,
  "xlayer-testnet": LOW_BASE_FEE_CAPS,
  "polygon-mainnet": POLYGON_FEE_CAPS,
  "polygon-amoy": AMOY_FEE_CAPS,
};

/** Builds the unsigned operation skeleton a sponsor may only augment. */
export function baseOp(params: { feeCaps: UserOpFeeCaps; sender: Hex; nonce: bigint; callData: Hex; paymaster: Hex | null; callGasLimit: bigint }): UserOpV07 {
  const sponsored = params.paymaster !== null;
  return {
    sender: params.sender,
    nonce: toHex(params.nonce),
    callData: params.callData,
    callGasLimit: toHex(params.callGasLimit),
    verificationGasLimit: toHex(GAS_PROFILE.verificationGasLimit),
    preVerificationGas: toHex(GAS_PROFILE.preVerificationGas),
    maxFeePerGas: toHex(params.feeCaps.maxFeePerGas),
    maxPriorityFeePerGas: toHex(params.feeCaps.maxPriorityFeePerGas),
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

const MODE_SINGLE: Hex = pad("0x00", { size: 32 });
const MODE_BATCH: Hex = pad("0x01", { size: 32, dir: "right" });

/** Wraps one call in DeleGator's packed single execution mode. */
export function executeSingle(target: Hex, value: bigint, inner: Hex): Hex {
  return encodeFunctionData({
    abi: MULTISIG_DELEGATOR_ABI,
    functionName: "execute",
    args: [MODE_SINGLE, concat([target, pad(toHex(value), { size: 32 }), inner])],
  });
}

/** One wallet_sendCalls-compatible execution record. */
export interface Execution {
  target: Hex;
  value: bigint;
  callData: Hex;
}

/** Wraps execution records in DeleGator's atomic batch mode. */
export function executeBatch(executions: readonly Execution[]): Hex {
  const encoded = encodeAbiParameters(parseAbiParameters("(address target, uint256 value, bytes callData)[]"), [executions]);
  return encodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, functionName: "execute", args: [MODE_BATCH, encoded] });
}

/** Converts a wire grant to the complete Solidity ABI tuple. */
function delegationArg(delegation: DelegationWire) {
  return {
    delegate: delegation.delegate,
    delegator: delegation.delegator,
    authority: delegation.authority,
    caveats: delegation.caveats.map((caveat) => ({ enforcer: caveat.enforcer, terms: caveat.terms, args: caveat.args })),
    salt: delegation.salt,
    signature: delegation.signature,
  };
}

/** Encodes adapter.activateGrant(delegation). */
export function activateGrantCalldata(delegation: DelegationWire): Hex {
  return encodeFunctionData({ abi: ANAFI_DF_ADAPTER_ABI, functionName: "activateGrant", args: [delegationArg(delegation)] });
}

/** Encodes adapter-bound AnafiDslRegistry.commitDsl. */
export function commitDslCalldata(commitment: Hex, validUntil: bigint, engineSig: Hex, adapter: Hex): Hex {
  return encodeFunctionData({
    abi: ANAFI_DSL_REGISTRY_ABI,
    functionName: "commitDsl",
    args: [commitment, validUntil, engineSig, adapter],
  });
}

/** Encodes DelegationManager.disableDelegation for independent revocation. */
export function disableDelegationCalldata(delegation: DelegationWire): Hex {
  return encodeFunctionData({ abi: DELEGATION_MANAGER_ABI, functionName: "disableDelegation", args: [delegationArg(delegation)] });
}

/** Builds an adapter-bound sponsored DSL commit UserOp. */
export function commitOp(params: {
  feeCaps: UserOpFeeCaps;
  aa: Hex;
  nonce: bigint;
  dslRegistry: Hex;
  adapter: Hex;
  paymaster: Hex;
  commitment: Hex;
  validUntil: bigint;
  engineSig: Hex;
}): UserOpV07 {
  return baseOp({
    feeCaps: params.feeCaps,
    sender: params.aa,
    nonce: params.nonce,
    callData: executeSingle(params.dslRegistry, 0n, commitDslCalldata(params.commitment, params.validUntil, params.engineSig, params.adapter)),
    paymaster: params.paymaster,
    callGasLimit: GAS_PROFILE.callGasLimit,
  });
}

/** Builds a sponsored DF adapter activation UserOp. */
export function activateGrantOp(params: { feeCaps: UserOpFeeCaps; aa: Hex; nonce: bigint; adapter: Hex; paymaster: Hex; delegation: DelegationWire }): UserOpV07 {
  return baseOp({
    feeCaps: params.feeCaps,
    sender: params.aa,
    nonce: params.nonce,
    callData: executeSingle(params.adapter, 0n, activateGrantCalldata(params.delegation)),
    paymaster: params.paymaster,
    callGasLimit: GAS_PROFILE.callGasLimit,
  });
}

/** Builds an atomic canonical-manager disable and adapter activation UserOp. */
export function switchGrantOp(params: {
  feeCaps: UserOpFeeCaps;
  aa: Hex;
  nonce: bigint;
  adapter: Hex;
  delegationManager: Hex;
  paymaster: Hex;
  oldDelegation: DelegationWire;
  newDelegation: DelegationWire;
}): UserOpV07 {
  const callData = executeBatch([
    { target: params.delegationManager, value: 0n, callData: disableDelegationCalldata(params.oldDelegation) },
    { target: params.adapter, value: 0n, callData: activateGrantCalldata(params.newDelegation) },
  ]);
  return baseOp({ feeCaps: params.feeCaps, sender: params.aa, nonce: params.nonce, callData, paymaster: params.paymaster, callGasLimit: GAS_PROFILE.batchCallGasLimit });
}

/** Builds a sponsored canonical-manager revocation UserOp. */
export function revokeOp(params: { feeCaps: UserOpFeeCaps; aa: Hex; nonce: bigint; delegationManager: Hex; paymaster: Hex; delegation: DelegationWire }): UserOpV07 {
  return baseOp({
    feeCaps: params.feeCaps,
    sender: params.aa,
    nonce: params.nonce,
    callData: executeSingle(params.delegationManager, 0n, disableDelegationCalldata(params.delegation)),
    paymaster: params.paymaster,
    callGasLimit: GAS_PROFILE.callGasLimit,
  });
}

/** Builds wallet_sendCalls records for activation/replacement plus DSL commit. */
export function buildDfGrantAndCommitCalls(params: {
  adapter: Hex;
  delegationManager: Hex;
  dslRegistry: Hex;
  delegation: DelegationWire;
  predecessor?: DelegationWire;
  commitment: Hex;
  validUntil: bigint;
  engineSig: Hex;
}): Execution[] {
  return [
    ...(params.predecessor
      ? [{ target: params.delegationManager, value: 0n, callData: disableDelegationCalldata(params.predecessor) }]
      : []),
    { target: params.adapter, value: 0n, callData: activateGrantCalldata(params.delegation) },
    {
      target: params.dslRegistry,
      value: 0n,
      callData: commitDslCalldata(params.commitment, params.validUntil, params.engineSig, params.adapter),
    },
  ];
}

/** Builds the independently submittable manager revocation call. */
export function buildDfRevokeCall(delegationManager: Hex, delegation: DelegationWire): Execution {
  return { target: delegationManager, value: 0n, callData: disableDelegationCalldata(delegation) };
}

/** Builds a standalone transfer UserOp. */
export function sendOp(params: { feeCaps: UserOpFeeCaps; aa: Hex; nonce: bigint; paymaster: Hex; target: Hex; value: bigint; inner: Hex }): UserOpV07 {
  return baseOp({
    feeCaps: params.feeCaps,
    sender: params.aa,
    nonce: params.nonce,
    callData: executeSingle(params.target, params.value, params.inner),
    paymaster: params.paymaster,
    callGasLimit: GAS_PROFILE.callGasLimit,
  });
}

/** Encodes ERC-20 transfer calldata for sendOp. */
export function erc20TransferCalldata(recipient: Hex, amount: bigint): Hex {
  return encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [recipient, amount] });
}

/** Packs two uint128 values into one bytes32. */
function packPair(high: Hex, low: Hex): Hex {
  return concat([pad(high, { size: 16 }), pad(low, { size: 16 })]);
}

/** Packs an ERC-4337 v0.7 operation for DeleGator EIP-712 signing. */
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

/** DeleGator packed UserOp EIP-712 type. */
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

/** On-chain DeleGator EIP-712 domain. */
export interface WalletDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: Hex;
}

/** Builds the typed data a deployed DeleGator signs for a UserOp. */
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

type SponsoredOpFieldComparison = "bytes" | "quantity" | "sponsorFills";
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

function sponsoredOpFieldChanged(before: UserOpV07, after: UserOpV07, field: keyof UserOpV07, comparison: SponsoredOpFieldComparison): boolean {
  switch (comparison) {
    case "sponsorFills":
      return false;
    case "bytes":
      return (before[field] ?? "0x").toLowerCase() !== (after[field] ?? "0x").toLowerCase();
    case "quantity":
      return BigInt(before[field] ?? "0x0") !== BigInt(after[field] ?? "0x0");
  }
}

/** Rejects every sponsor mutation except filling paymasterData. */
export function assertSponsoredUnchanged(before: UserOpV07, after: UserOpV07, expectedPaymaster: Hex): void {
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
