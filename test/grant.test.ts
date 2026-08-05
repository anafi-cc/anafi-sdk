import { hashStruct } from "viem";
import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import { DELEGATION_EIP712_TYPES, delegationGrantHash, delegationTypedData, enforcerTerms, grantPerTxMax, UNCAPPED_PER_TX_MAX } from "../src/grant";
import type { DelegationDomain, DelegationWire } from "../src/grant";

describe("enforcerTerms", () => {
  it("matches the Rust vector", () => {
    const { perTxMax, expected } = vectors.enforcerTerms;
    expect(enforcerTerms(BigInt(perTxMax))).toBe(expected);
  });
});

describe("grantPerTxMax", () => {
  function grantWithTerms(terms: `0x${string}`): DelegationWire {
    return {
      delegate: "0x0000000000000000000000000000000000000001",
      delegator: "0x0000000000000000000000000000000000000002",
      authority: "0x0000000000000000000000000000000000000003",
      caveats: [{ enforcer: "0x0000000000000000000000000000000000000004", terms, args: "0x" }],
      salt: 0n,
      signature: "0x",
    };
  }

  it("round-trips whatever enforcerTerms encoded", () => {
    expect(grantPerTxMax(grantWithTerms(enforcerTerms(25_000_000n)))).toBe(25_000_000n);
  });

  // The exact terms blob of the grant that reverted `TransferAmountExceedsMax()`
  // in a live session, taken from the engine's `delegation_grants` row. Its cap
  // was 25 USDC while the rule had been updated to send 50 — the case this
  // function exists to let the UI catch before it asks for a signature.
  it("reads the cap out of a real on-chain grant", () => {
    const live =
      "0x000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000017d78400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000000e000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000" as const;
    expect(grantPerTxMax(grantWithTerms(live))).toBe(25_000_000n);
  });

  it("returns null rather than guessing at terms it cannot decode", () => {
    expect(grantPerTxMax(grantWithTerms("0xdeadbeef"))).toBeNull();
    expect(grantPerTxMax({ ...grantWithTerms("0x"), caveats: [] })).toBeNull();
  });

  // The default every grant this front end issues now carries. Zero is the
  // enforcer's "no cap" sentinel, so reporting it as a cap *of zero* would
  // invert the meaning and make an unbounded grant look maximally restrictive.
  it("reports the uncapped sentinel as no cap, not a cap of zero", () => {
    expect(grantPerTxMax(grantWithTerms(enforcerTerms(UNCAPPED_PER_TX_MAX)))).toBeNull();
  });
});

describe("delegationGrantHash", () => {
  it("matches the Rust vector", () => {
    const v = vectors.grantHash;
    expect(
      delegationGrantHash({
        delegate: v.delegate as `0x${string}`,
        delegator: v.delegator as `0x${string}`,
        authority: v.authority as `0x${string}`,
        caveats: [{ enforcer: v.enforcer as `0x${string}`, terms: v.termsHex as `0x${string}`, args: "0x" }],
        salt: BigInt(v.salt),
        signature: "0x",
      }),
    ).toBe(v.expected);
  });

  it("ignores caveat args and the grant signature", () => {
    const v = vectors.grantHash;
    const base = {
      delegate: v.delegate as `0x${string}`,
      delegator: v.delegator as `0x${string}`,
      authority: v.authority as `0x${string}`,
      salt: BigInt(v.salt),
    };
    const withArgs = delegationGrantHash({
      ...base,
      caveats: [{ enforcer: v.enforcer as `0x${string}`, terms: v.termsHex as `0x${string}`, args: "0xdeadbeef" }],
      signature: "0xabcd",
    });
    expect(withArgs).toBe(v.expected);
  });
});

describe("delegationTypedData", () => {
  const v = vectors.grantHash;
  const domain: DelegationDomain = {
    name: "MultiSigDeleGator",
    version: "1",
    chainId: 31337,
    verifyingContract: v.delegator as `0x${string}`,
  };

  it("signs the exact struct delegationGrantHash hashes, under the given domain", () => {
    const d: DelegationWire = {
      delegate: v.delegate as `0x${string}`,
      delegator: v.delegator as `0x${string}`,
      authority: v.authority as `0x${string}`,
      caveats: [{ enforcer: v.enforcer as `0x${string}`, terms: v.termsHex as `0x${string}`, args: "0x" }],
      salt: BigInt(v.salt),
      signature: "0x" as const,
    };
    const td = delegationTypedData(d, domain);

    expect(td.domain).toEqual(domain);
    expect(td.primaryType).toBe("Delegation");
    // Re-hashing the signed message with no domain must reproduce
    // delegationGrantHash's digest exactly. If the two functions ever built
    // their message objects independently and drifted apart, this equality
    // is where that drift would show up — the grant would hash correctly but
    // sign a different struct, a bug that otherwise only surfaces as an
    // on-chain signature-recovery failure with no local signal.
    const rehashed = hashStruct({ data: td.message, primaryType: "Delegation", types: DELEGATION_EIP712_TYPES });
    expect(rehashed).toBe(delegationGrantHash(d));
  });

  it("ignores caveat args and the grant signature in the signed message", () => {
    const d: DelegationWire = {
      delegate: v.delegate as `0x${string}`,
      delegator: v.delegator as `0x${string}`,
      authority: v.authority as `0x${string}`,
      caveats: [{ enforcer: v.enforcer as `0x${string}`, terms: v.termsHex as `0x${string}`, args: "0xdeadbeef" }],
      salt: BigInt(v.salt),
      signature: "0xabcd" as const,
    };
    const td = delegationTypedData(d, domain);

    expect(td.message.caveats).toEqual([{ enforcer: v.enforcer, terms: v.termsHex }]);
    expect(hashStruct({ data: td.message, primaryType: "Delegation", types: DELEGATION_EIP712_TYPES })).toBe(v.expected);
  });
});
