import { decodeFunctionData } from "viem";
import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import { SAFE_ABI } from "../src/abi";
import {
  buildSafeBatchTransaction,
  buildSafeCallTransaction,
  buildSafeDisableModuleLeg,
  buildSafeDslCommitLeg,
  buildSafeEnableModuleLeg,
  execTransactionCalldata,
  previousSafeModule,
  safeTxSigningHash,
  SAFE_MODULE_LIST_SENTINEL,
  SAFE_OPERATION_CALL,
  SAFE_OPERATION_DELEGATECALL,
} from "../src/safe";
import type { Hex } from "../src/types";

const batchVector = vectors.safeEnableAndCommitBatch;
const SAFE = batchVector.safe as Hex;
const ADAPTER = batchVector.adapter as Hex;
const MULTI_SEND = vectors.safeTxDigest.multiSend as Hex;

function enableAndCommitTransaction() {
  const commit = buildSafeDslCommitLeg({
    dslRegistry: batchVector.dslRegistry as Hex,
    adapter: ADAPTER,
    commitment: batchVector.commitment as Hex,
    validUntil: BigInt(batchVector.validUntil),
    engineSig: batchVector.engineSig as Hex,
  });
  return buildSafeBatchTransaction(MULTI_SEND, [buildSafeEnableModuleLeg(SAFE, ADAPTER), commit], BigInt(vectors.safeTxDigest.nonce));
}

describe("Safe adapter calls", () => {
  it("matches the generated standalone enable vector", () => {
    const vector = vectors.safeEnableModuleCall;
    const leg = buildSafeEnableModuleLeg(vector.safe as Hex, vector.adapter as Hex);
    expect(leg.calldata).toBe(vector.expected);
    expect(decodeFunctionData({ abi: SAFE_ABI, data: leg.calldata })).toMatchObject({ functionName: "enableModule", args: [vector.adapter] });
  });

  it("matches the generated standalone disable vector", () => {
    const vector = vectors.safeDisableModuleCall;
    const leg = buildSafeDisableModuleLeg(vector.safe as Hex, vector.adapter as Hex, vector.prevModule as Hex);
    expect(leg.calldata).toBe(vector.expected);
    expect(decodeFunctionData({ abi: SAFE_ABI, data: leg.calldata })).toMatchObject({ functionName: "disableModule", args: [vector.prevModule, vector.adapter] });
  });

  it("uses a plain Safe call for one leg", () => {
    const leg = buildSafeEnableModuleLeg(SAFE, ADAPTER);
    expect(buildSafeCallTransaction(leg.target, leg.calldata, 0n).operation).toBe(SAFE_OPERATION_CALL);
  });
});

describe("Safe enable plus commit", () => {
  it("matches the generated MultiSend bytes and digest", () => {
    const tx = enableAndCommitTransaction();
    expect(tx.data).toBe(batchVector.expected);
    expect(tx.operation).toBe(SAFE_OPERATION_DELEGATECALL);
    expect(safeTxSigningHash(SAFE, Number(vectors.safeTxDigest.chainId), tx)).toBe(vectors.safeTxDigest.expected);
  });

  it("rejects one-call MultiSend construction", () => {
    expect(() => buildSafeBatchTransaction(MULTI_SEND, [buildSafeEnableModuleLeg(SAFE, ADAPTER)], 0n)).toThrow(/at least two/);
  });
});

describe("Safe owner transaction helpers", () => {
  it("repeats all signed fields in execTransaction calldata", () => {
    const tx = enableAndCommitTransaction();
    const signature = `0x${"ab".repeat(65)}` as Hex;
    const decoded = decodeFunctionData({ abi: SAFE_ABI, data: execTransactionCalldata(tx, signature) });
    expect(decoded.args).toEqual([tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, signature]);
  });

  it("finds the actual linked-list predecessor", () => {
    const other = `0x${"11".repeat(20)}` as Hex;
    expect(previousSafeModule([ADAPTER, other], ADAPTER)).toBe(SAFE_MODULE_LIST_SENTINEL);
    expect(previousSafeModule([other, ADAPTER], ADAPTER)).toBe(other);
    expect(previousSafeModule([other], ADAPTER)).toBeNull();
  });
});
