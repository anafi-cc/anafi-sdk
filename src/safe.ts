import { concat, concatHex, encodeFunctionData, encodePacked, getCreate2Address, hashTypedData, keccak256, pad, size, toHex, zeroAddress } from "viem";
import { ANAFI_DSL_REGISTRY_ABI, SAFE_ABI, SAFE_MULTI_SEND_ABI } from "./abi";
import type { Hex } from "./types";

/** The operation byte for a plain Safe call and a MultiSend record. */
export const SAFE_OPERATION_CALL = 0;
/** The operation byte for a Safe delegatecall into MultiSend. */
export const SAFE_OPERATION_DELEGATECALL = 1;
/** The head and tail sentinel of Safe's module linked list. */
export const SAFE_MODULE_LIST_SENTINEL: Hex = "0x0000000000000000000000000000000000000001";

/** Safe transaction EIP-712 fields in the contract's exact order. */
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

/** One zero-value call inside a Safe MultiSend batch. */
export interface SafeBatchLeg {
  target: Hex;
  calldata: Hex;
}

/** The fields signed by Safe owners and repeated in execTransaction. */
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

/** Builds the initializer used by Anafi's deterministic 1-of-1 Safe. */
export function safeSetupInitializer(owner: Hex): Hex {
  return encodeFunctionData({
    abi: SAFE_ABI,
    functionName: "setup",
    args: [[owner], 1n, zeroAddress, "0x", zeroAddress, zeroAddress, 0n, zeroAddress],
  });
}

/** Derives the owner-bound nonce passed to SafeProxyFactory. */
export function safeSaltNonce(owner: Hex): bigint {
  return BigInt(keccak256(owner));
}

/** Predicts SafeProxyFactory.createProxyWithNonce from live factory bytecode. */
export function predictSafeAddress(params: { proxyFactory: Hex; singleton: Hex; proxyCreationCode: Hex; owner: Hex }): Hex {
  const initializer = safeSetupInitializer(params.owner);
  const saltNonce = safeSaltNonce(params.owner);
  const salt = keccak256(concat([keccak256(initializer), pad(toHex(saltNonce), { size: 32 })]));
  const bytecodeHash = keccak256(concat([params.proxyCreationCode, pad(params.singleton, { size: 32 })]));
  return getCreate2Address({ from: params.proxyFactory, salt, bytecodeHash });
}

/** Builds a refund-free Safe transaction. */
function buildUnrefundedSafeTransaction(to: Hex, data: Hex, operation: number, nonce: bigint): SafeTransaction {
  return {
    to,
    value: 0n,
    data,
    operation,
    safeTxGas: 0n,
    baseGas: 0n,
    gasPrice: 0n,
    gasToken: zeroAddress,
    refundReceiver: zeroAddress,
    nonce,
  };
}

/** Builds a Safe transaction containing one plain call. */
export function buildSafeCallTransaction(to: Hex, calldata: Hex, nonce: bigint): SafeTransaction {
  return buildUnrefundedSafeTransaction(to, calldata, SAFE_OPERATION_CALL, nonce);
}

/** Builds a real MultiSend batch executed in the Safe's context. */
export function buildSafeBatchTransaction(multiSend: Hex, legs: readonly SafeBatchLeg[], nonce: bigint): SafeTransaction {
  if (legs.length < 2) throw new Error("Safe MultiSend requires at least two calls");
  return buildUnrefundedSafeTransaction(multiSend, multiSendCalldata(legs), SAFE_OPERATION_DELEGATECALL, nonce);
}

/** Packs Safe MultiSend records without separators. */
export function packMultiSendRecords(legs: readonly SafeBatchLeg[]): Hex {
  return concatHex(
    legs.map((leg) => encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [SAFE_OPERATION_CALL, leg.target, 0n, BigInt(size(leg.calldata)), leg.calldata])),
  );
}

/** Wraps packed records in MultiSend.multiSend. */
export function multiSendCalldata(legs: readonly SafeBatchLeg[]): Hex {
  return encodeFunctionData({ abi: SAFE_MULTI_SEND_ABI, functionName: "multiSend", args: [packMultiSendRecords(legs)] });
}

/** Builds the one call that enables an adapter at a Safe's owner door. */
export function buildSafeEnableModuleLeg(safe: Hex, adapter: Hex): SafeBatchLeg {
  return { target: safe, calldata: encodeFunctionData({ abi: SAFE_ABI, functionName: "enableModule", args: [adapter] }) };
}

/** Builds the one call that disables an adapter at its actual list position. */
export function buildSafeDisableModuleLeg(safe: Hex, adapter: Hex, prevModule: Hex): SafeBatchLeg {
  return { target: safe, calldata: encodeFunctionData({ abi: SAFE_ABI, functionName: "disableModule", args: [prevModule, adapter] }) };
}

/** Builds the adapter-bearing DSL commit call used in Safe batches. */
export function buildSafeDslCommitLeg(params: { dslRegistry: Hex; adapter: Hex; commitment: Hex; validUntil: bigint; engineSig: Hex }): SafeBatchLeg {
  return {
    target: params.dslRegistry,
    calldata: encodeFunctionData({
      abi: ANAFI_DSL_REGISTRY_ABI,
      functionName: "commitDsl",
      args: [params.commitment, params.validUntil, params.engineSig, params.adapter],
    }),
  };
}

/** Builds the typed data a Safe owner signs. */
export function safeTxTypedData(safe: Hex, chainId: number, tx: SafeTransaction) {
  return { domain: { chainId, verifyingContract: safe }, types: SAFE_TX_EIP712_TYPES, primaryType: "SafeTx" as const, message: tx };
}

/** Computes the Safe transaction digest. */
export function safeTxSigningHash(safe: Hex, chainId: number, tx: SafeTransaction): Hex {
  return hashTypedData(safeTxTypedData(safe, chainId, tx));
}

/** Repeats a signed Safe transaction's fields in execTransaction calldata. */
export function execTransactionCalldata(tx: SafeTransaction, signatures: Hex): Hex {
  return encodeFunctionData({
    abi: SAFE_ABI,
    functionName: "execTransaction",
    args: [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, signatures],
  });
}

/** Finds an adapter's predecessor in Safe's newest-first module list. */
export function previousSafeModule(modules: readonly Hex[], adapter: Hex): Hex | null {
  const index = modules.findIndex((module) => module.toLowerCase() === adapter.toLowerCase());
  if (index < 0) return null;
  return index === 0 ? SAFE_MODULE_LIST_SENTINEL : modules[index - 1];
}
