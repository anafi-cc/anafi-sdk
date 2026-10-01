import { decodeFunctionData, sliceHex } from "viem";
import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import { ANAFI_DF_ADAPTER_ABI, ANAFI_DSL_REGISTRY_ABI, DELEGATION_MANAGER_ABI, MULTISIG_DELEGATOR_ABI } from "../src/abi";
import { buildDelegation, type DelegationWire } from "../src/grant";
import {
  assertSponsoredUnchanged,
  buildDfGrantAndCommitCalls,
  buildDfRevokeCall,
  commitDslCalldata,
  baseOp,
  commitOp,
  GAS_PROFILE,
  revokeOp,
  USER_OP_FEE_CAPS,
  type UserOpV07,
} from "../src/userop";
import { NETWORKS, type Hex } from "../src/types";

/** The caps the ops built below carry; which network's is immaterial to what
 * those tests assert. */
const feeCaps = USER_OP_FEE_CAPS.anvil;

const AA = `0x${"aa".repeat(20)}` as Hex;
const ADAPTER = vectors.dslCommitCall.adapter as Hex;
const PAYMASTER = `0x${"77".repeat(20)}` as Hex;
const DSL_REGISTRY = `0x${"55".repeat(20)}` as Hex;
const MANAGER = `0x${"44".repeat(20)}` as Hex;

function unsignedOp(): UserOpV07 {
  return commitOp({
    feeCaps,
    aa: AA,
    nonce: 2n,
    dslRegistry: DSL_REGISTRY,
    adapter: ADAPTER,
    paymaster: PAYMASTER,
    commitment: vectors.dslCommitCall.commitment as Hex,
    validUntil: BigInt(vectors.dslCommitCall.validUntil),
    engineSig: vectors.dslCommitCall.engineSig as Hex,
  });
}

function grant(salt: bigint): DelegationWire {
  return {
    ...buildDelegation({ delegate: ADAPTER, delegator: AA, authority: `0x${"ff".repeat(32)}`, salt }),
    signature: `0x${"ab".repeat(65)}`,
  };
}

describe("adapter-bearing commit builders", () => {
  it("matches the generated inner calldata vector", () => {
    const vector = vectors.dslCommitCall;
    expect(commitDslCalldata(vector.commitment as Hex, BigInt(vector.validUntil), vector.engineSig as Hex, vector.adapter as Hex)).toBe(vector.expected);
  });

  it("wraps the adapter-bound call in one DeleGator execution", () => {
    const op = unsignedOp();
    const decoded = decodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, data: op.callData });
    const inner = sliceHex(decoded.args[1] as Hex, 52);
    expect(decodeFunctionData({ abi: ANAFI_DSL_REGISTRY_ABI, data: inner })).toMatchObject({
      functionName: "commitDsl",
      args: [vectors.dslCommitCall.commitment, BigInt(vectors.dslCommitCall.validUntil), vectors.dslCommitCall.engineSig, ADAPTER],
    });
  });
});

describe("DF wallet call batches", () => {
  it("orders replacement revoke, activation and commit atomically", () => {
    const oldGrant = grant(1n);
    const newGrant = grant(2n);
    const calls = buildDfGrantAndCommitCalls({
      adapter: ADAPTER,
      delegationManager: MANAGER,
      dslRegistry: DSL_REGISTRY,
      delegation: newGrant,
      predecessor: oldGrant,
      commitment: vectors.dslCommitCall.commitment as Hex,
      validUntil: BigInt(vectors.dslCommitCall.validUntil),
      engineSig: vectors.dslCommitCall.engineSig as Hex,
    });
    expect(calls.map((call) => call.target)).toEqual([MANAGER, ADAPTER, DSL_REGISTRY]);
    expect(decodeFunctionData({ abi: DELEGATION_MANAGER_ABI, data: calls[0].callData }).functionName).toBe("disableDelegation");
    expect(decodeFunctionData({ abi: ANAFI_DF_ADAPTER_ABI, data: calls[1].callData }).functionName).toBe("activateGrant");
    expect(decodeFunctionData({ abi: ANAFI_DSL_REGISTRY_ABI, data: calls[2].callData }).functionName).toBe("commitDsl");
  });

  it("keeps independent revocation pointed at the configured manager", () => {
    expect(buildDfRevokeCall(MANAGER, grant(1n)).target).toBe(MANAGER);
  });

  it("routes sponsored revocation through the configured canonical manager", () => {
    const op = revokeOp({ feeCaps, aa: AA, nonce: 4n, delegationManager: MANAGER, paymaster: PAYMASTER, delegation: grant(1n) });
    const outer = decodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, data: op.callData });
    const packed = outer.args[1] as Hex;
    expect(sliceHex(packed, 0, 20)).toBe(MANAGER);
    expect(decodeFunctionData({ abi: DELEGATION_MANAGER_ABI, data: sliceHex(packed, 52) }).functionName).toBe("disableDelegation");
  });
});

describe("sponsor mutation protection", () => {
  it("accepts only a filled paymasterData field", () => {
    const before = unsignedOp();
    expect(() => assertSponsoredUnchanged(before, { ...before, paymasterData: "0x1234" }, PAYMASTER)).not.toThrow();
  });

  it("rejects substituted calldata and payer", () => {
    const before = unsignedOp();
    expect(() => assertSponsoredUnchanged(before, { ...before, callData: "0x1234", paymasterData: "0x12" }, PAYMASTER)).toThrow(/callData/);
    expect(() => assertSponsoredUnchanged(before, { ...before, paymaster: AA, paymasterData: "0x12" }, PAYMASTER)).toThrow(/expected paymaster/);
  });
});

describe("USER_OP_FEE_CAPS", () => {
  // Both fee fields are inside what the user signs, so this package — a client
  // seat — chooses them from its own table. The vectors are generated from
  // Rust's `UserOpFeeCaps::for_network` over every network, so a row added or
  // repriced there reds this test rather than signing ops priced for another
  // chain.
  it("agrees with Rust's fee caps on every network", () => {
    for (const network of NETWORKS) {
      expect(USER_OP_FEE_CAPS[network].maxFeePerGas, network).toBe(BigInt(vectors.userOpMaxFeePerGasWei[network]));
      expect(USER_OP_FEE_CAPS[network].maxPriorityFeePerGas, network).toBe(BigInt(vectors.userOpMaxPriorityFeePerGasWei[network]));
    }
    expect(Object.keys(vectors.userOpMaxFeePerGasWei).sort()).toEqual([...NETWORKS].sort());
  });

  // Equal fields switch the EntryPoint to its legacy mode, which bills the
  // ceiling flat whatever the base fee is.
  it("keeps every network's tip strictly under its ceiling", () => {
    for (const network of NETWORKS) {
      expect(USER_OP_FEE_CAPS[network].maxPriorityFeePerGas, network).toBeLessThan(USER_OP_FEE_CAPS[network].maxFeePerGas);
    }
  });

  it("prices a Polygon op for Polygon's base fee, not X Layer's", () => {
    const built = baseOp({ feeCaps: USER_OP_FEE_CAPS["polygon-mainnet"], sender: "0x1111111111111111111111111111111111111111", nonce: 0n, callData: "0x", paymaster: null, callGasLimit: GAS_PROFILE.callGasLimit });
    expect(BigInt(built.maxFeePerGas)).toBe(1_000_000_000_000n);
    expect(BigInt(built.maxPriorityFeePerGas)).toBe(30_000_000_000n);
  });
});
