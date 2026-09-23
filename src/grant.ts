import { hashStruct } from "viem";
import type { Hex } from "./types";

/** One historical Delegation Framework caveat as it travels on chain. */
export interface CaveatWire {
  enforcer: Hex;
  terms: Hex;
  args: Hex;
}

/** A signed Delegation Framework grant. */
export interface DelegationWire {
  delegate: Hex;
  delegator: Hex;
  authority: Hex;
  caveats: CaveatWire[];
  salt: bigint;
  signature: Hex;
}

/** Delegation Framework EIP-712 types in their on-chain field order. */
export const DELEGATION_EIP712_TYPES = {
  Caveat: [
    { name: "enforcer", type: "address" },
    { name: "terms", type: "bytes" },
  ],
  Delegation: [
    { name: "delegate", type: "address" },
    { name: "delegator", type: "address" },
    { name: "authority", type: "bytes32" },
    { name: "caveats", type: "Caveat[]" },
    { name: "salt", type: "uint256" },
  ],
} as const;

/** The EIP-712 domain of the canonical DelegationManager. */
export interface DelegationDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: Hex;
}

/** Maps a wire grant onto the signature/hash struct, excluding args/signature. */
function delegationMessage(delegation: DelegationWire) {
  return {
    delegate: delegation.delegate,
    delegator: delegation.delegator,
    authority: delegation.authority,
    caveats: delegation.caveats.map((caveat) => ({ enforcer: caveat.enforcer, terms: caveat.terms })),
    salt: delegation.salt,
  };
}

/** Computes the bare Delegation EIP-712 struct hash for any decoded grant. */
export function delegationGrantHash(delegation: DelegationWire): Hex {
  return hashStruct({
    data: delegationMessage(delegation),
    primaryType: "Delegation",
    types: DELEGATION_EIP712_TYPES,
  });
}

/** Builds the typed data the delegator signs for a grant. */
export function delegationTypedData(delegation: DelegationWire, domain: DelegationDomain) {
  return {
    domain,
    types: DELEGATION_EIP712_TYPES,
    primaryType: "Delegation" as const,
    message: delegationMessage(delegation),
  };
}

/** Builds a v1 DF grant with the adapter as delegate and no caveats. */
export function buildDelegation(params: { delegate: Hex; delegator: Hex; authority: Hex; salt: bigint }): DelegationWire {
  return {
    delegate: params.delegate,
    delegator: params.delegator,
    authority: params.authority,
    caveats: [],
    salt: params.salt,
    signature: "0x",
  };
}
