import { concatHex, encodeFunctionData, encodePacked, hashTypedData, size } from "viem";
import { ANAFI_SAFE_MODULE_ABI, SAFE_ABI, SAFE_MULTI_SEND_ABI } from "./abi";
import type { Hex } from "./types";

/**
 * The Safe leg's owner-door construction: the calls that grant and revoke
 * Anafi's execution module at a Safe, the batch they travel in, and the
 * EIP-712 material an owner signs over one `execTransaction`.
 *
 * Mirrors `core/client/src/safe.rs` byte for byte, and the pinned vectors
 * (`test/vectors.json`'s `safeModuleGrantBatch` and `safeTxDigest`) are what
 * hold the two together: a Safe verifies its owners' signatures itself, so a
 * digest that drifts from Safe's own produces a signature nothing here can
 * detect and `checkSignatures` rejects on chain.
 *
 * A Safe never delegates a signature to Anafi. Everything built here is signed
 * by the *owners* and submittable by anyone — which is what lets the backend
 * relay one (`POST /api/safe/sponsor_exec`) while holding no authority over
 * the account.
 */

/** The `operation` byte for a plain call, in a Safe transaction and in a
 * `MultiSend` record alike. */
export const SAFE_OPERATION_CALL = 0;

/** The `operation` byte for a delegatecall, which is how a Safe runs a
 * `MultiSend` batch in its own context. */
export const SAFE_OPERATION_DELEGATECALL = 1;

/** The head of a `SafeProxy`'s module linked list, and the predecessor of the
 * most recently enabled module in it. */
export const SAFE_MODULE_LIST_SENTINEL: Hex = "0x0000000000000000000000000000000000000001";

/**
 * The EIP-712 type of one Safe transaction, exactly as `Safe.sol` declares it.
 *
 * The field list *is* the typehash preimage: reordering or renaming one entry
 * produces a signature the Safe rejects at `checkSignatures`.
 */
export const SAFE_TX_EIP712_TYPES = {
  SafeTx: [
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" },
    { name: "safeTxGas", type: "uint256" },
    { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" },
    { name: "gasToken", type: "address" },
    { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

/** One call inside an owner-door batch: where it goes and what it says. Never
 * carries value — every record built here is a configuration call, and the
 * backend funds no leg that moves coin out of a Safe. */
export interface SafeBatchLeg {
  target: Hex;
  calldata: Hex;
}

/**
 * One Safe transaction, in the field order `execTransaction` takes and the
 * EIP-712 struct hash uses.
 *
 * `nonce` is the Safe's own transaction counter at signing time; the Safe
 * rejects a signature over any other value, which is what makes each signed
 * transaction usable once.
 */
export interface SafeTransaction {
  to: Hex;
  value: bigint;
  data: Hex;
  operation: number;
  safeTxGas: bigint;
  baseGas: bigint;
  gasPrice: bigint;
  gasToken: Hex;
  refundReceiver: Hex;
  nonce: bigint;
}

const ZERO_ADDRESS: Hex = "0x0000000000000000000000000000000000000000";

/** A refund-free transaction: no gas cap, no refund accounting, no refund
 * receiver — so the submitter pays and nothing leaves the Safe. */
function unrefunded(to: Hex, data: Hex, operation: number, nonce: bigint): SafeTransaction {
  return {
    to,
    value: 0n,
    data,
    operation,
    safeTxGas: 0n,
    baseGas: 0n,
    gasPrice: 0n,
    gasToken: ZERO_ADDRESS,
    refundReceiver: ZERO_ADDRESS,
    nonce,
  };
}

/** The transaction that makes one plain call from the Safe. */
export function buildSafeCallTransaction(to: Hex, calldata: Hex, nonce: bigint): SafeTransaction {
  return unrefunded(to, calldata, SAFE_OPERATION_CALL, nonce);
}

/**
 * The transaction that runs `legs` as one batch, delegatecalling `multiSend`.
 *
 * The delegatecall is what makes the records execute as the Safe itself, so a
 * record calling the Safe's own `enableModule` passes its `authorized` check.
 */
export function buildSafeBatchTransaction(multiSend: Hex, legs: readonly SafeBatchLeg[], nonce: bigint): SafeTransaction {
  return unrefunded(multiSend, multiSendCalldata(legs), SAFE_OPERATION_DELEGATECALL, nonce);
}

/** `legs` as `MultiSend`'s packed payload: `operation[1] ‖ to[20] ‖ value[32]
 * ‖ dataLength[32] ‖ data`, concatenated with no separator. */
export function packMultiSendRecords(legs: readonly SafeBatchLeg[]): Hex {
  return concatHex(
    legs.map((leg) => encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [SAFE_OPERATION_CALL, leg.target, 0n, BigInt(size(leg.calldata)), leg.calldata])),
  );
}

/** The `multiSend` call wrapping {@link packMultiSendRecords}. */
export function multiSendCalldata(legs: readonly SafeBatchLeg[]): Hex {
  return encodeFunctionData({ abi: SAFE_MULTI_SEND_ABI, functionName: "multiSend", args: [packMultiSendRecords(legs)] });
}

/** The typed-data payload an owner of `safe` signs to authorize `tx`. */
export function safeTxTypedData(safe: Hex, chainId: number, tx: SafeTransaction) {
  return {
    domain: { chainId, verifyingContract: safe },
    types: SAFE_TX_EIP712_TYPES,
    primaryType: "SafeTx" as const,
    message: tx,
  };
}

/** The digest {@link safeTxTypedData} resolves to — the value the Safe itself
 * answers `getTransactionHash` with. */
export function safeTxSigningHash(safe: Hex, chainId: number, tx: SafeTransaction): Hex {
  return hashTypedData(safeTxTypedData(safe, chainId, tx));
}

/**
 * The full `execTransaction` calldata for `tx` under `signatures`.
 *
 * `signatures` is the owners' packed signature blob, which for a 1-of-1 Safe
 * is one 65-byte `r ‖ s ‖ v` over {@link safeTxSigningHash}.
 */
export function execTransactionCalldata(tx: SafeTransaction, signatures: Hex): Hex {
  return encodeFunctionData({
    abi: SAFE_ABI,
    functionName: "execTransaction",
    args: [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, signatures],
  });
}

/**
 * The batch that grants Anafi over `safe`: the module admitted at the Safe's
 * own door, then the account's grant recorded at the module.
 *
 * `avatar` is what the module executes each redemption leg against — the zero
 * address resolves to the Safe itself, and any other address is a Zodiac-style
 * modifier the Safe has separately put in front of itself.
 *
 * The order matters: the module's `enable` is only reachable as the Safe, and
 * a batch that recorded the grant before admitting the module would grant
 * against a door that is still shut.
 */
export function safeModuleGrantLegs(safe: Hex, anafiSafeModule: Hex, avatar: Hex = ZERO_ADDRESS): SafeBatchLeg[] {
  return [
    { target: safe, calldata: encodeFunctionData({ abi: SAFE_ABI, functionName: "enableModule", args: [anafiSafeModule] }) },
    { target: anafiSafeModule, calldata: encodeFunctionData({ abi: ANAFI_SAFE_MODULE_ABI, functionName: "enable", args: [avatar] }) },
  ];
}

/**
 * The batch that ends the grant: cleared at the module, then removed from the
 * Safe's module door.
 *
 * `prevModule` is the module the Safe's linked list holds ahead of
 * `anafiSafeModule`, which is {@link SAFE_MODULE_LIST_SENTINEL} when Anafi's
 * is the most recently enabled one.
 *
 * The Safe leg's exit does not need this batch and does not need Anafi: the
 * `disableModule` half alone ends every redemption, through the Safe's own
 * door, funded by whoever submits it.
 */
export function safeModuleRevocationLegs(safe: Hex, anafiSafeModule: Hex, prevModule: Hex = SAFE_MODULE_LIST_SENTINEL): SafeBatchLeg[] {
  return [
    { target: anafiSafeModule, calldata: encodeFunctionData({ abi: ANAFI_SAFE_MODULE_ABI, functionName: "disable" }) },
    { target: safe, calldata: encodeFunctionData({ abi: SAFE_ABI, functionName: "disableModule", args: [prevModule, anafiSafeModule] }) },
  ];
}

/**
 * The predecessor of `anafiSafeModule` in a Safe's module linked list, given
 * that list newest-first as `getModulesPaginated` reports it.
 *
 * `null` when the module is not in the list at all, which is the "nothing to
 * revoke" answer rather than a position to guess at — passing the sentinel
 * there would build a `disableModule` the Safe reverts.
 */
export function previousSafeModule(modules: readonly Hex[], anafiSafeModule: Hex): Hex | null {
  const index = modules.findIndex((module) => module.toLowerCase() === anafiSafeModule.toLowerCase());
  if (index < 0) return null;
  return index === 0 ? SAFE_MODULE_LIST_SENTINEL : modules[index - 1];
}
