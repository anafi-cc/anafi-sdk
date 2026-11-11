import { decodeFunctionData, getAddress, keccak256 } from "viem";
import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import { SAFE_ABI, SAFE_TO_L2_SETUP_ABI } from "../src/abi";
import {
  buildSafeBatchTransaction,
  buildSafeCallTransaction,
  buildSafeDisableModuleLeg,
  buildSafeDslCommitLeg,
  buildSafeEnableModuleLeg,
  execTransactionCalldata,
  predictSafeAddress,
  previousSafeModule,
  safeSetupInitializer,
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

/**
 * The fixed inputs of the cross-language Safe address vector, and the address
 * they derive to, taken from `core/contracts/test/SafeAddressVector.t.sol`
 * (whose formula is checked there against a factory that really creates the
 * proxy) and mirrored in `core/client/src/safe_address.rs`.
 */
const SAFE_ADDRESS_VECTOR = {
  proxyFactory: `0x${"66".repeat(20)}` as Hex,
  singleton: `0x${"77".repeat(20)}` as Hex,
  singletonL2: `0x${"99".repeat(20)}` as Hex,
  toL2Setup: `0x${"aa".repeat(20)}` as Hex,
  owner: `0x${"88".repeat(20)}` as Hex,
  safe: "0xbDa65Ab6Fd64Fb93de30C958Bd927b86150fD342" as Hex,
  proxyCreationCodeHash: "0x73450f9ac038983ab3e4b4700e0704236250b9ef37436579e9def927b830e3c1" as Hex,
  /** The vendored Safe 1.5.0 `SafeProxy` creation code, as the repo compiles it. */
  proxyCreationCode:
    "0x608060405234801561000f575f80fd5b5060405161016538038061016583398101604081905261002e916100b7565b6001600160a01b0381166100935760405162461bcd60e51b815260206004820152602260248201527f496e76616c69642073696e676c65746f6e20616464726573732070726f766964604482015261195960f21b606482015260840160405180910390fd5b5f80546001600160a01b0319166001600160a01b03929092169190911790556100e4565b5f602082840312156100c7575f80fd5b81516001600160a01b03811681146100dd575f80fd5b9392505050565b6075806100f05f395ff3fe60806040525f5463a619486e5f3560e01c036021578060601b606c5260206060f35b365f80375f80365f845af490503d5f803e80603a573d5ffd5b503d5ff3fea2646970667358221220a8b9057e318412892f07a209caab0e8b966dabc0d6dcb120914b423e136e5f5e64736f6c63430008170033" as Hex,
};

function buildSafeEnableAndCommitTransaction() {
  const commit = buildSafeDslCommitLeg({
    dslRegistry: batchVector.dslRegistry as Hex,
    adapter: ADAPTER,
    commitment: batchVector.commitment as Hex,
    validUntil: BigInt(batchVector.validUntil),
    engineSig: batchVector.engineSig as Hex,
  });
  return buildSafeBatchTransaction(
    MULTI_SEND,
    [buildSafeEnableModuleLeg(SAFE, ADAPTER), commit],
    BigInt(vectors.safeTxDigest.nonce),
  );
}

describe("Safe adapter calls", () => {
  it("matches the generated standalone enable vector", () => {
    const vector = vectors.safeEnableModuleCall;
    const leg = buildSafeEnableModuleLeg(vector.safe as Hex, vector.adapter as Hex);
    expect(leg.calldata).toBe(vector.expected);
    expect(decodeFunctionData({ abi: SAFE_ABI, data: leg.calldata })).toMatchObject({
      functionName: "enableModule",
      args: [vector.adapter],
    });
  });

  it("matches the generated standalone disable vector", () => {
    const vector = vectors.safeDisableModuleCall;
    const leg = buildSafeDisableModuleLeg(vector.safe as Hex, vector.adapter as Hex, vector.prevModule as Hex);
    expect(leg.calldata).toBe(vector.expected);
    expect(decodeFunctionData({ abi: SAFE_ABI, data: leg.calldata })).toMatchObject({
      functionName: "disableModule",
      args: [vector.prevModule, vector.adapter],
    });
  });

  it("matches the generated adapter-bound commit vector", () => {
    const vector = vectors.dslCommitCall;
    const leg = buildSafeDslCommitLeg({
      dslRegistry: batchVector.dslRegistry as Hex,
      adapter: vector.adapter as Hex,
      commitment: vector.commitment as Hex,
      validUntil: BigInt(vector.validUntil),
      engineSig: vector.engineSig as Hex,
    });
    expect(leg.calldata).toBe(vector.expected);
  });

  it("uses a plain Safe call for one leg", () => {
    const leg = buildSafeEnableModuleLeg(SAFE, ADAPTER);
    expect(buildSafeCallTransaction(leg.target, leg.calldata, 0n).operation).toBe(SAFE_OPERATION_CALL);
  });
});

describe("Safe enable plus commit", () => {
  it("matches the generated MultiSend bytes and digest", () => {
    const tx = buildSafeEnableAndCommitTransaction();
    expect(tx.data).toBe(batchVector.expected);
    expect(tx.operation).toBe(SAFE_OPERATION_DELEGATECALL);
    expect(safeTxSigningHash(SAFE, Number(vectors.safeTxDigest.chainId), tx)).toBe(vectors.safeTxDigest.expected);
  });

  it("rejects one-call MultiSend construction", () => {
    expect(() => buildSafeBatchTransaction(MULTI_SEND, [buildSafeEnableModuleLeg(SAFE, ADAPTER)], 0n)).toThrow(
      /at least two/,
    );
  });
});

describe("Safe owner transaction helpers", () => {
  it("repeats all signed fields in execTransaction calldata", () => {
    // Every field differs from every other of its type, so a swap of two fields changes the calldata.
    const tx = {
      to: `0x${"a1".repeat(20)}` as Hex,
      value: 5n,
      data: "0xc0ffee" as Hex,
      operation: SAFE_OPERATION_DELEGATECALL,
      safeTxGas: 11n,
      baseGas: 13n,
      gasPrice: 17n,
      gasToken: `0x${"b2".repeat(20)}` as Hex,
      refundReceiver: `0x${"c3".repeat(20)}` as Hex,
      nonce: 19n,
    };
    const signature = `0x${"ab".repeat(65)}` as Hex;
    const decoded = decodeFunctionData({ abi: SAFE_ABI, data: execTransactionCalldata(tx, signature) });
    expect(decoded.functionName).toBe("execTransaction");
    expect(decoded.args).toEqual([
      getAddress(`0x${"a1".repeat(20)}`),
      5n,
      "0xc0ffee",
      1,
      11n,
      13n,
      17n,
      getAddress(`0x${"b2".repeat(20)}`),
      getAddress(`0x${"c3".repeat(20)}`),
      signature,
    ]);
  });

  it("finds the actual linked-list predecessor", () => {
    const other = `0x${"11".repeat(20)}` as Hex;
    expect(previousSafeModule([ADAPTER, other], ADAPTER)).toBe(SAFE_MODULE_LIST_SENTINEL);
    expect(previousSafeModule([other, ADAPTER], ADAPTER)).toBe(other);
    expect(previousSafeModule([other], ADAPTER)).toBeNull();
  });
});

describe("Safe address prediction", () => {
  it("derives the address the Solidity vector pins", () => {
    expect(keccak256(SAFE_ADDRESS_VECTOR.proxyCreationCode)).toBe(SAFE_ADDRESS_VECTOR.proxyCreationCodeHash);
    expect(predictSafeAddress(SAFE_ADDRESS_VECTOR)).toBe(SAFE_ADDRESS_VECTOR.safe);
  });

  it("binds every release address and the owner", () => {
    const base = predictSafeAddress(SAFE_ADDRESS_VECTOR);
    for (const field of ["proxyFactory", "singleton", "singletonL2", "toL2Setup", "owner"] as const) {
      const moved = { ...SAFE_ADDRESS_VECTOR, [field]: `0x${"12".repeat(20)}` as Hex };
      expect(predictSafeAddress(moved), field).not.toBe(base);
    }
  });

  it("initializes a 1-of-1 Safe that delegatecalls the L2 setup with the L2 singleton", () => {
    const initializer = safeSetupInitializer(SAFE_ADDRESS_VECTOR);
    const setup = decodeFunctionData({ abi: SAFE_ABI, data: initializer });
    if (setup.functionName !== "setup") throw new Error(`the initializer is ${setup.functionName}, not setup`);
    const [owners, threshold, to, data, fallbackHandler] = setup.args;
    expect(owners).toEqual([SAFE_ADDRESS_VECTOR.owner]);
    expect(threshold).toBe(1n);
    expect(to).toBe(getAddress(SAFE_ADDRESS_VECTOR.toL2Setup));
    expect(fallbackHandler).toBe("0x0000000000000000000000000000000000000000");
    expect(decodeFunctionData({ abi: SAFE_TO_L2_SETUP_ABI, data })).toEqual({
      functionName: "setupToL2",
      args: [getAddress(SAFE_ADDRESS_VECTOR.singletonL2)],
    });
  });
});
