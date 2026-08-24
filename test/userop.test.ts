import { describe, expect, it } from "vitest";
import { assertSponsoredUnchanged, baseOp, commitOp, executeSingle, GAS_PROFILE, onboardOp, packUserOp, userOpTypedData, type UserOpV07 } from "../src/userop";
import type { DelegationWire } from "../src/grant";
import type { Hex } from "../src/types";

const op: UserOpV07 = {
  sender: "0x1111111111111111111111111111111111111111",
  nonce: "0x0",
  callData: "0xabcdef",
  callGasLimit: "0x2",
  verificationGasLimit: "0x1",
  preVerificationGas: "0x3",
  maxFeePerGas: "0x5",
  maxPriorityFeePerGas: "0x4",
  paymaster: "0x2222222222222222222222222222222222222222",
  paymasterVerificationGasLimit: "0x6",
  paymasterPostOpGasLimit: "0x7",
  paymasterData: "0xbeef",
  signature: "0x",
};

describe("packUserOp", () => {
  it("packs verificationGasLimit high and callGasLimit low", () => {
    // verificationGasLimit=1 in the high 128 bits, callGasLimit=2 in the low.
    expect(packUserOp(op).accountGasLimits).toBe("0x0000000000000000000000000000000100000000000000000000000000000002");
  });

  it("packs maxPriorityFeePerGas high and maxFeePerGas low", () => {
    expect(packUserOp(op).gasFees).toBe("0x0000000000000000000000000000000400000000000000000000000000000005");
  });

  it("lays paymasterAndData out as paymaster ‖ vgl(16) ‖ postOp(16) ‖ data", () => {
    expect(packUserOp(op).paymasterAndData).toBe("0x2222222222222222222222222222222222222222" + "00000000000000000000000000000006" + "00000000000000000000000000000007" + "beef");
  });

  it("emits empty initCode and paymasterAndData when both are absent", () => {
    const bare = packUserOp({ ...op, paymaster: undefined, paymasterData: "0x" });
    expect(bare.initCode).toBe("0x");
    expect(bare.paymasterAndData).toBe("0x");
  });

  it("concatenates factory and factoryData into initCode", () => {
    const withFactory = packUserOp({
      ...op,
      factory: "0x3333333333333333333333333333333333333333",
      factoryData: "0xc0ffee",
    });
    expect(withFactory.initCode).toBe("0x3333333333333333333333333333333333333333c0ffee");
  });
});

describe("baseOp", () => {
  const AA = "0x1111111111111111111111111111111111111111" as const;
  const PAYMASTER = "0x2222222222222222222222222222222222222222" as const;

  it("carries the gas profile Rust's builders use", () => {
    // Pinned against `core/client/src/userop.rs`'s constants. These are fixed
    // rather than estimated on both sides; a client that quietly disagreed
    // would still be sponsorable, so nothing else would catch a drift.
    const built = baseOp({ sender: AA, nonce: 7n, callData: "0x", paymaster: PAYMASTER, callGasLimit: GAS_PROFILE.callGasLimit });
    expect(built.nonce).toBe("0x7");
    expect(BigInt(built.callGasLimit)).toBe(500_000n);
    expect(BigInt(built.verificationGasLimit)).toBe(500_000n);
    expect(BigInt(built.preVerificationGas)).toBe(100_000n);
    expect(BigInt(built.maxFeePerGas)).toBe(2_000_000_000n);
    expect(BigInt(built.maxPriorityFeePerGas)).toBe(1_000_000_000n);
    expect(BigInt(built.paymasterVerificationGasLimit!)).toBe(200_000n);
    expect(BigInt(built.paymasterPostOpGasLimit!)).toBe(50_000n);
    expect(built.signature).toBe("0x");
    expect(built.paymasterData).toBe("0x");
  });

  it("leaves out the paymaster fields entirely when self-funded", () => {
    const built = baseOp({ sender: AA, nonce: 0n, callData: "0x", paymaster: null, callGasLimit: GAS_PROFILE.callGasLimit });
    expect(built.paymaster).toBeUndefined();
    expect(built.paymasterVerificationGasLimit).toBeUndefined();
  });
});

describe("onboardOp", () => {
  const AA = "0x1111111111111111111111111111111111111111" as const;
  const OTHER = "0x2222222222222222222222222222222222222222" as const;
  const delegation: DelegationWire = {
    delegate: OTHER,
    delegator: AA,
    authority: `0x${"ff".repeat(32)}`,
    caveats: [{ enforcer: OTHER, terms: "0x", args: "0x" }],
    salt: 1n,
    signature: "0xdead",
  };
  const params = {
    aa: AA,
    nonce: 0n,
    anafiRegistry: OTHER,
    dslRegistry: OTHER,
    paymaster: OTHER,
    delegation,
    dslCommitment: `0x${"ab".repeat(32)}` as const,
    dslValidUntil: 1_800_000_000n,
    dslEngineSig: "0xee" as const,
  };

  it("raises verificationGasLimit for the deploy the initCode performs", () => {
    // Pinned against `core/client/src/userop.rs`'s `ONBOARD_VERIFICATION_GAS_LIMIT`.
    // In ERC-4337 v0.7 the factory call is metered out of `verificationGasLimit`
    // alongside `validateUserOp`, so the wallet's whole construction comes out
    // of this number — and `sponsor` does not adjust it. Left at the shared
    // profile's 500 000, a chain whose deploy costs more than the untested
    // margin fails as a validation-phase out-of-gas that reverts `handleOps`
    // outright, taking the transaction with it.
    const op = onboardOp({ ...params, deploy: { walletFactory: OTHER, userEoa: OTHER } });
    expect(BigInt(op.verificationGasLimit)).toBe(1_000_000n);
    expect(BigInt(op.callGasLimit)).toBe(GAS_PROFILE.batchCallGasLimit);
  });

  it("leaves verificationGasLimit at the shared profile when there is no deploy", () => {
    // A wallet that already exists is not constructed by this operation, so
    // the onboard batch asks the paymaster to reserve no more than any other
    // flow does.
    const op = onboardOp(params);
    expect(op.factory).toBeUndefined();
    expect(BigInt(op.verificationGasLimit)).toBe(GAS_PROFILE.verificationGasLimit);
  });

  it("leaves every other builder on the shared verification profile", () => {
    const op = commitOp({ aa: AA, nonce: 0n, dslRegistry: OTHER, paymaster: OTHER, commitment: `0x${"ab".repeat(32)}`, validUntil: 1n, engineSig: "0xee" });
    expect(BigInt(op.verificationGasLimit)).toBe(GAS_PROFILE.verificationGasLimit);
  });
});

describe("executeSingle", () => {
  it("packs the execution calldata rather than ABI-encoding it", () => {
    // `target(20) ‖ value(32 BE) ‖ inner`, abi.encodePacked — an ABI-encoded
    // tuple here would be a well-formed call the wallet decodes as garbage.
    const data = executeSingle("0x3333333333333333333333333333333333333333", 9n, "0xc0ffee");
    expect(data.includes(`3333333333333333333333333333333333333333${"00".repeat(31)}09c0ffee`)).toBe(true);
    // Mode word: CALLTYPE_SINGLE is all zeroes.
    expect(data.includes("00".repeat(32))).toBe(true);
  });
});

describe("assertSponsoredUnchanged", () => {
  const sent: UserOpV07 = { ...op, paymasterData: "0x" };
  const PAYMASTER = "0x2222222222222222222222222222222222222222" as const;

  it("accepts an op that came back with only paymasterData filled", () => {
    expect(() => assertSponsoredUnchanged(sent, { ...sent, paymasterData: "0xbeef" }, PAYMASTER)).not.toThrow();
  });

  it("rejects a changed sender, nonce, factory, factoryData, callData, or signature", () => {
    const tamper: Array<[keyof UserOpV07, string]> = [
      ["sender", "0x9999999999999999999999999999999999999999"],
      ["nonce", "0x1"],
      ["factory", "0x9999999999999999999999999999999999999999"],
      ["factoryData", "0xdead"],
      ["callData", "0xdead"],
      ["signature", "0xdead"],
    ];
    for (const [field, value] of tamper) {
      expect(() => assertSponsoredUnchanged(sent, { ...sent, [field]: value }, PAYMASTER), `tampering with ${field} must be caught`).toThrow(
        new RegExp(`sponsor changed \`${field}\``),
      );
    }
  });

  it("rejects a starved callGasLimit — the substitution that burns a nonce and reads as a contract revert", () => {
    // The sharp one. Validation still passes with a too-small callGasLimit, so
    // the operation lands: the account's execution runs out of gas, the
    // EntryPoint records the op as failed, the nonce is consumed, and the only
    // thing the client can report is an inner revert — indistinguishable from a
    // rule the contract genuinely refused. Repeated, it censors every commit,
    // activation and revoke while looking like the chain's own answer.
    expect(() => assertSponsoredUnchanged(sent, { ...sent, callGasLimit: "0x5208", paymasterData: "0xbeef" }, PAYMASTER)).toThrow(
      /sponsor changed `callGasLimit`/,
    );
  });

  it("rejects a changed maxFeePerGas", () => {
    expect(() => assertSponsoredUnchanged(sent, { ...sent, maxFeePerGas: "0x1", paymasterData: "0xbeef" }, PAYMASTER)).toThrow(/sponsor changed `maxFeePerGas`/);
  });

  it("rejects a rewritten verification, pre-verification, priority-fee or paymaster gas number", () => {
    // Every one of these is inside what the account signature covers, and in a
    // sponsored op every one is charged to the operator's paymaster deposit. A
    // lowered verificationGasLimit leaves the op unable to validate at all; a
    // raised preVerificationGas or priority fee spends the deposit on terms the
    // signer never agreed to.
    const tamper: Array<[keyof UserOpV07, string]> = [
      ["verificationGasLimit", "0x5208"],
      ["preVerificationGas", "0x989680"],
      ["maxPriorityFeePerGas", "0x5"],
      ["paymasterVerificationGasLimit", "0x4c4b40"],
      ["paymasterPostOpGasLimit", "0x4c4b40"],
    ];
    for (const [field, value] of tamper) {
      expect(
        () => assertSponsoredUnchanged(sent, { ...sent, [field]: value, paymasterData: "0xbeef" }, PAYMASTER),
        `tampering with ${field} must be caught`,
      ).toThrow(new RegExp(`sponsor changed \`${field}\``));
    }
  });

  it("pins every field the wire type has, so a field added later is guarded without editing the check", () => {
    // The property rather than a sample of it. `assertSponsoredUnchanged` is
    // driven by a `Record` over `keyof UserOpV07`, so a field added to the wire
    // type has no entry, does not compile, and cannot be silently exempt. This
    // table is a `Record` for the same reason: it stops compiling until the new
    // field is given a rewritten value here too, so the test cannot quietly
    // stop covering the type it claims to cover.
    const rewritten: Record<keyof UserOpV07, Hex> = {
      sender: "0x9999999999999999999999999999999999999999",
      nonce: "0x1",
      factory: "0x9999999999999999999999999999999999999999",
      factoryData: "0xdead",
      callData: "0xdead",
      callGasLimit: "0x5208",
      verificationGasLimit: "0x5208",
      preVerificationGas: "0x989680",
      maxFeePerGas: "0x9",
      maxPriorityFeePerGas: "0x5",
      paymaster: "0x9999999999999999999999999999999999999999",
      paymasterVerificationGasLimit: "0x4c4b40",
      paymasterPostOpGasLimit: "0x4c4b40",
      paymasterData: "0xbeef",
      signature: "0xdead",
    };
    const honest = { ...sent, paymasterData: "0xbeef" as Hex };
    for (const [field, value] of Object.entries(rewritten) as [keyof UserOpV07, Hex][]) {
      // The one field a sponsor is entitled to write — and the honest fill is
      // exactly what the accepting case above already pins.
      if (field === "paymasterData") continue;
      expect(() => assertSponsoredUnchanged(sent, { ...honest, [field]: value }, PAYMASTER), `a rewritten ${field} must be caught`).toThrow();
    }
  });

  it("compares the pinned quantities by value, not by their hex spelling", () => {
    // `callGasLimit` and friends are quantities, and the round trip re-renders
    // them: a leading zero nibble that survives one encoder and not the other
    // is the same number, and rejecting it would refuse every honest sponsor.
    const padded = { ...sent, callGasLimit: "0x0002" as `0x${string}`, nonce: "0x00" as `0x${string}`, paymasterData: "0xbeef" as `0x${string}` };
    expect(() => assertSponsoredUnchanged(sent, padded, PAYMASTER)).not.toThrow();
  });

  it("rejects a sponsor that filled nothing — an op the paymaster never agreed to fund", () => {
    expect(() => assertSponsoredUnchanged(sent, { ...sent }, PAYMASTER)).toThrow(/sponsor must fill `paymasterData`/);
  });

  it("rejects an op that already carried paymasterData on the way out", () => {
    // The client leaves the tail empty for the sponsor to fill, so a non-empty
    // one on the request means this is not the op `sponsor` was asked about.
    const preFilled = { ...sent, paymasterData: "0xc0ffee" as `0x${string}` };
    expect(() => assertSponsoredUnchanged(preFilled, { ...preFilled, paymasterData: "0xbeef" }, PAYMASTER)).toThrow(/sponsor must fill `paymasterData`/);
  });

  it("rejects an op routed through some other paymaster", () => {
    expect(() => assertSponsoredUnchanged(sent, { ...sent, paymaster: "0x9999999999999999999999999999999999999999" }, PAYMASTER)).toThrow(
      /not the expected paymaster/,
    );
  });

  it("accepts a lowercased echo of checksummed calldata — the same bytes, not a substituted call", () => {
    // The live failure this pins: an address embedded in packed calldata keeps
    // the case the caller's config spelled it in, and the backend echoes the
    // same bytes back as Rust's lowercase hex.
    const checksummed = { ...sent, callData: "0xe9ae5c538A791620dd6260079BF849Dc5567aDC3F2FdC318" as `0x${string}` };
    const echoed = { ...checksummed, callData: checksummed.callData.toLowerCase() as `0x${string}`, paymasterData: "0xbeef" as `0x${string}` };
    expect(() => assertSponsoredUnchanged(checksummed, echoed, PAYMASTER)).not.toThrow();
  });

  it("compares the paymaster case-insensitively — a checksummed echo is not a substitution", () => {
    const echoed = { ...sent, paymaster: PAYMASTER.toUpperCase().replace("0X", "0x") as `0x${string}`, paymasterData: "0xbeef" as `0x${string}` };
    expect(() => assertSponsoredUnchanged(sent, echoed, PAYMASTER)).not.toThrow();
  });
});

describe("userOpTypedData", () => {
  it("declares the DeleGatorCore PackedUserOperation type in field order", () => {
    const td = userOpTypedData(
      op,
      {
        name: "MultiSigDeleGator",
        version: "1",
        chainId: 31337,
        verifyingContract: op.sender,
      },
      "0x4444444444444444444444444444444444444444",
    );
    expect(td.primaryType).toBe("PackedUserOperation");
    // Full { name, type } pairs, not just names -- a lone type typo (e.g.
    // accountGasLimits as "bytes" instead of "bytes32") changes the typehash
    // without changing any field's name, so a names-only assertion would miss
    // it. This is the literal field list from DeleGatorCore.sol:53-55.
    expect(td.types.PackedUserOperation).toEqual([
      { name: "sender", type: "address" },
      { name: "nonce", type: "uint256" },
      { name: "initCode", type: "bytes" },
      { name: "callData", type: "bytes" },
      { name: "accountGasLimits", type: "bytes32" },
      { name: "preVerificationGas", type: "uint256" },
      { name: "gasFees", type: "bytes32" },
      { name: "paymasterAndData", type: "bytes" },
      { name: "entryPoint", type: "address" },
    ]);
  });

  it("requires the caller's entryPoint in the signed message (no silent zero-address default)", () => {
    const td = userOpTypedData(
      op,
      {
        name: "MultiSigDeleGator",
        version: "1",
        chainId: 31337,
        verifyingContract: op.sender,
      },
      "0x4444444444444444444444444444444444444444",
    );
    expect(td.message.entryPoint).toBe("0x4444444444444444444444444444444444444444");
  });
});
