import { decodeFunctionData, size, sliceHex } from "viem";
import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import { ANAFI_SAFE_MODULE_ABI, SAFE_ABI } from "../src/abi";
import {
  buildSafeBatchTransaction,
  buildSafeCallTransaction,
  execTransactionCalldata,
  packMultiSendRecords,
  previousSafeModule,
  safeModuleGrantLegs,
  safeModuleRevocationLegs,
  safeTxSigningHash,
  SAFE_MODULE_LIST_SENTINEL,
  SAFE_OPERATION_CALL,
  SAFE_OPERATION_DELEGATECALL,
} from "../src/safe";
import type { Hex } from "../src/types";

const SAFE = vectors.safeModuleGrantBatch.safe as Hex;
const MODULE = vectors.safeModuleGrantBatch.anafiSafeModule as Hex;
const AVATAR = vectors.safeModuleGrantBatch.avatar as Hex;
const MULTI_SEND = vectors.safeTxDigest.multiSend as Hex;
const CHAIN_ID = Number(vectors.safeTxDigest.chainId);
const NONCE = BigInt(vectors.safeTxDigest.nonce);

/** The grant batch as the vector's inputs produce it. */
function grantBatch() {
  return buildSafeBatchTransaction(MULTI_SEND, safeModuleGrantLegs(SAFE, MODULE, AVATAR), NONCE);
}

describe("the Safe module grant batch", () => {
  // The bytes an owner is asked to authorize. A Safe checks its owners'
  // signatures itself, so nothing on this side would notice a batch that
  // drifted from what Rust builds — the vector is what does.
  it("matches the Rust vector", () => {
    expect(grantBatch().data).toBe(vectors.safeModuleGrantBatch.expected);
  });

  it("opens the Safe's module door before it records the grant", () => {
    const [enableAtSafe, enableAtModule] = safeModuleGrantLegs(SAFE, MODULE, AVATAR);
    expect(enableAtSafe.target).toBe(SAFE);
    expect(decodeFunctionData({ abi: SAFE_ABI, data: enableAtSafe.calldata })).toMatchObject({ functionName: "enableModule", args: [MODULE] });
    expect(enableAtModule.target).toBe(MODULE);
    expect(decodeFunctionData({ abi: ANAFI_SAFE_MODULE_ABI, data: enableAtModule.calldata })).toMatchObject({ functionName: "enable", args: [AVATAR] });
  });

  it("clears the grant before it closes the door on revocation", () => {
    const [disableAtModule, disableAtSafe] = safeModuleRevocationLegs(SAFE, MODULE);
    expect(disableAtModule.target).toBe(MODULE);
    expect(decodeFunctionData({ abi: ANAFI_SAFE_MODULE_ABI, data: disableAtModule.calldata }).functionName).toBe("disable");
    expect(disableAtSafe.target).toBe(SAFE);
    expect(decodeFunctionData({ abi: SAFE_ABI, data: disableAtSafe.calldata })).toMatchObject({
      functionName: "disableModule",
      args: [SAFE_MODULE_LIST_SENTINEL, MODULE],
    });
  });

  // The record layout is what the backend's payment policy walks by offset, so
  // a leg it cannot find at the declared offset is a leg it cannot judge.
  it("packs each leg at its declared offset, carrying no value", () => {
    const legs = safeModuleGrantLegs(SAFE, MODULE, AVATAR);
    const packed = packMultiSendRecords(legs);
    let cursor = 0;
    for (const leg of legs) {
      expect(sliceHex(packed, cursor, cursor + 1)).toBe("0x00");
      expect(sliceHex(packed, cursor + 1, cursor + 21).toLowerCase()).toBe(leg.target.toLowerCase());
      expect(BigInt(sliceHex(packed, cursor + 21, cursor + 53))).toBe(0n);
      const length = Number(BigInt(sliceHex(packed, cursor + 53, cursor + 85)));
      expect(length).toBe(size(leg.calldata));
      expect(sliceHex(packed, cursor + 85, cursor + 85 + length)).toBe(leg.calldata);
      cursor += 85 + length;
    }
    expect(cursor).toBe(size(packed));
  });

  it("runs the batch as a delegatecall, so its records execute as the Safe", () => {
    expect(grantBatch().operation).toBe(SAFE_OPERATION_DELEGATECALL);
    expect(buildSafeCallTransaction(MODULE, "0x1234", NONCE).operation).toBe(SAFE_OPERATION_CALL);
  });
});

describe("the SafeTx digest", () => {
  it("matches the Rust vector", () => {
    expect(safeTxSigningHash(SAFE, CHAIN_ID, grantBatch())).toBe(vectors.safeTxDigest.expected);
  });

  // Every input is inside the digest, so nothing about what was authorized can
  // be swapped after the owner signed it.
  it("binds the Safe, the chain and the nonce", () => {
    const base = safeTxSigningHash(SAFE, CHAIN_ID, grantBatch());
    expect(safeTxSigningHash(MULTI_SEND, CHAIN_ID, grantBatch())).not.toBe(base);
    expect(safeTxSigningHash(SAFE, CHAIN_ID + 1, grantBatch())).not.toBe(base);
    expect(safeTxSigningHash(SAFE, CHAIN_ID, buildSafeBatchTransaction(MULTI_SEND, safeModuleGrantLegs(SAFE, MODULE, AVATAR), NONCE + 1n))).not.toBe(base);
  });
});

describe("execTransactionCalldata", () => {
  // The wrapper repeats the signed fields; a wrapper that changed one would
  // present the Safe with a transaction its owners never authorized.
  it("repeats the signed fields and carries the signature", () => {
    const tx = grantBatch();
    const signature = `0x${"ab".repeat(65)}` as Hex;
    const decoded = decodeFunctionData({ abi: SAFE_ABI, data: execTransactionCalldata(tx, signature) });
    expect(decoded.functionName).toBe("execTransaction");
    expect(decoded.args).toEqual([tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, signature]);
  });
});

describe("previousSafeModule", () => {
  const OTHER: Hex = "0x1111111111111111111111111111111111111111";

  it("names the sentinel for the most recently enabled module", () => {
    expect(previousSafeModule([MODULE, OTHER], MODULE)).toBe(SAFE_MODULE_LIST_SENTINEL);
  });

  it("names the entry ahead of the module in the list", () => {
    expect(previousSafeModule([OTHER, MODULE], MODULE)).toBe(OTHER);
  });

  it("compares addresses without regard to checksum casing", () => {
    expect(previousSafeModule([MODULE.toUpperCase().replace("0X", "0x") as Hex], MODULE)).toBe(SAFE_MODULE_LIST_SENTINEL);
  });

  // A module the list does not hold has no position, and guessing one would
  // build a `disableModule` the Safe reverts.
  it("answers null for a module that is not enabled", () => {
    expect(previousSafeModule([OTHER], MODULE)).toBeNull();
  });
});
