import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import { buildDelegation, delegationGrantHash, delegationTypedData, type DelegationWire } from "../src/grant";
import type { Hex } from "../src/types";

const ADAPTER = vectors.grantHash.delegate as Hex;
const DELEGATOR = vectors.grantHash.delegator as Hex;
const AUTHORITY = vectors.grantHash.authority as Hex;
const SALT = BigInt(vectors.grantHash.salt);

function vectorGrant(): DelegationWire {
  return buildDelegation({ delegate: ADAPTER, delegator: DELEGATOR, authority: AUTHORITY, salt: SALT });
}

describe("empty-caveat DF grants", () => {
  it("matches the generated Rust hash vector", () => {
    const grant = vectorGrant();
    expect(grant.caveats).toEqual([]);
    expect(delegationGrantHash(grant)).toBe(vectors.grantHash.expected);
  });

  it("signs the same struct whose hash identifies the grant", () => {
    const grant = vectorGrant();
    const typed = delegationTypedData(grant, { name: "DelegationManager", version: "1", chainId: 31337, verifyingContract: DELEGATOR });
    expect(typed.message).toEqual({ delegate: ADAPTER, delegator: DELEGATOR, authority: AUTHORITY, caveats: [], salt: SALT });
  });

  it("still hashes arbitrary recovered historical caveats", () => {
    const historical: DelegationWire = {
      ...vectorGrant(),
      caveats: [{ enforcer: `0x${"55".repeat(20)}`, terms: "0x1234", args: "0xabcd" }],
    };
    expect(delegationGrantHash(historical)).not.toBe(vectors.grantHash.expected);
    expect(delegationGrantHash({ ...historical, caveats: [{ ...historical.caveats[0], args: "0xffff" }] })).toBe(delegationGrantHash(historical));
  });
});
