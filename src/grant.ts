import { decodeAbiParameters, encodeAbiParameters, hashStruct, parseAbiParameters, zeroAddress } from "viem";
import type { Hex } from "./types";

/** One caveat as it travels on the wire (`args` is redemption-time data). */
export interface CaveatWire {
  enforcer: Hex;
  terms: Hex;
  args: Hex;
}

/** The delegation grant the backend relays and the registry emits. */
export interface DelegationWire {
  delegate: Hex;
  delegator: Hex;
  authority: Hex;
  caveats: CaveatWire[];
  salt: bigint;
  signature: Hex;
}

/**
 * The `perTxMax` that means "no per-transaction cap at all".
 *
 * Zero is the enforcer's own sentinel, not a cap of zero:
 * `AnafiCaveatEnforcer.beforeHook` guards the comparison with
 * `if (perTxMax != 0)`, so a zero here skips the check entirely rather than
 * rejecting every transfer.
 *
 * This is what the front end grants by default. A cap sounds free but is not:
 * it lives in the *grant*, while the amount it constrains lives in the rule,
 * and the two are changed by different flows with different signature counts.
 * Raising a rule's amount past a cap set at grant time produced a rule that
 * committed cleanly and then reverted `TransferAmountExceedsMax()` on every
 * firing, on chain, with nothing tying the failure back to the edit that caused
 * it. Until there is a product reason to bound a grant, not having the cap is
 * the simpler and safer default.
 */
export const UNCAPPED_PER_TX_MAX = 0n;

/**
 * `AnafiCaveatEnforcer` terms, ABI-encoded as top-level params to match
 * Solidity's `abi.decode(_terms, (uint64,uint256,address,uint256,address[],address[]))`
 * and `core/client/src/grant.rs`'s `enforcer_terms`.
 *
 * Most fields are off by default: expiry 0 (none), no balance floor, an empty
 * `tokenAllowlist` (no token restriction), and `perTxMax` whatever the caller
 * passes, which for this repo's front end is {@link UNCAPPED_PER_TX_MAX}.
 *
 * `approveSpenderAllowlist` is the one list whose empty state is the
 * *restrictive* one: the enforcer fails closed on ERC-20 `approve`, so an
 * empty allowlist forbids every approval the grant could make. That is right
 * for a send-only rule — sends never approve — but it is exactly what made
 * every `exchange` action revert `ApproveSpenderNotAllowed()` on chain: the
 * engine swaps by approving the chain's swap router and then calling it, and
 * the rule commits cleanly long before that approve fires. A caller on a
 * chain the engine swaps on passes that chain's canonical router here (the
 * webapp's per-chain `swapRouter`, mirroring
 * `core/engine/src/chain_registry/xlayer/mainnet.rs`'s `ROUTER`); the default
 * stays empty for chains with no router, keeping their grants approve-free.
 */
export function enforcerTerms(perTxMax: bigint, approveSpenderAllowlist: readonly Hex[] = []): Hex {
  return encodeAbiParameters(parseAbiParameters("uint64, uint256, address, uint256, address[], address[]"), [
    0n,
    perTxMax,
    zeroAddress,
    0n,
    [],
    approveSpenderAllowlist,
  ]);
}

/**
 * The `perTxMax` a live grant actually enforces, read back out of its caveat.
 *
 * The inverse of {@link enforcerTerms}, and needed because this cap is the one
 * limit the *chain* imposes on a rule while the rule itself lives off chain. A
 * grant is signed once, with a cap fixed at that moment; the rule's action
 * amount can then be changed later by a rule-only update, which never touches
 * the grant. Raise the amount past the cap and every firing afterwards reverts
 * with `TransferAmountExceedsMax()` — on chain, asynchronously, long after the
 * signature that caused it. Reading the cap is what lets a caller compare the
 * two up front instead.
 *
 * `null` means **no cap is in force**, which covers all three ways that
 * happens: the grant carries no caveat, its terms are not ones this SDK can
 * decode (a grant built elsewhere may enforce something else, and a fabricated
 * "cap" would be worse than no answer), or the cap is the
 * {@link UNCAPPED_PER_TX_MAX} sentinel. Collapsing those is deliberate — every
 * caller is asking the same question, "is there a bound I have to respect?",
 * and for all three the answer is no. Grants this front end issues now always
 * land in the third case; the check remains for grants signed before that, which
 * are still live on chain and still enforce what they were signed with.
 */
export function grantPerTxMax(delegation: DelegationWire): bigint | null {
  const caveat = delegation.caveats[0];
  if (!caveat) return null;
  try {
    const [, perTxMax] = decodeAbiParameters(parseAbiParameters("uint64, uint256, address, uint256, address[], address[]"), caveat.terms);
    return perTxMax === UNCAPPED_PER_TX_MAX ? null : perTxMax;
  } catch {
    return null;
  }
}

/**
 * The Delegation Framework's EIP-712 types.
 *
 * `Caveat` deliberately omits `args` and `Delegation` omits `signature`: a
 * grant's identity is independent of both (`core/common/src/delegation.rs:102-134`).
 * The type *names* are load-bearing — EIP-712 bakes them into the typehash,
 * which must equal the DF's on-chain `DELEGATION_TYPEHASH` / `CAVEAT_TYPEHASH`.
 */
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

/** The EIP-712 domain of the DelegationManager the grant is scoped to. */
export interface DelegationDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: Hex;
}

/** The `{enforcer, terms}`-only view of a caveat that the EIP-712 `Caveat`
 * type expects — `args` is deliberately dropped here, not carried through. */
function toEip712Caveats(caveats: CaveatWire[]) {
  return caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms }));
}

/**
 * The bare `Delegation` struct EIP-712 `message` object — the single place
 * that maps a {@link DelegationWire} onto the `DELEGATION_EIP712_TYPES` shape
 * (`args` and `signature` dropped, per the DF's on-chain struct).
 *
 * Both {@link delegationGrantHash} (hashes this with no domain) and
 * {@link delegationTypedData} (signs this with the real domain) build their
 * message from this one function, so the two can never hand-duplicate the
 * field list and drift apart — a drift there would mean a grant that hashes
 * correctly but is signed over a different struct, a mismatch that would only
 * surface as an on-chain signature-recovery failure with no local signal.
 */
function delegationMessage(d: DelegationWire) {
  return {
    delegate: d.delegate,
    delegator: d.delegator,
    authority: d.authority,
    caveats: toEip712Caveats(d.caveats),
    salt: d.salt,
  };
}

/**
 * The grant's EIP-712 struct hash — the identifier `disableDelegation` takes and
 * the key the engine stores the grant under.
 *
 * This is `keccak256(encodeData(...))` over the bare `Delegation` struct, with
 * no domain separator mixed in — the same value the Rust side produces via
 * `eip712_hash_struct()`. Note this is *not* `hashTypedData`: that function
 * always mixes in a domain hash (even an empty `{}` domain hashes to a
 * non-zero value), so it would compute a different, domain-bound digest.
 * Signing uses {@link delegationTypedData} with the real domain instead.
 */
export function delegationGrantHash(d: DelegationWire): Hex {
  return hashStruct({
    data: delegationMessage(d),
    primaryType: "Delegation",
    types: DELEGATION_EIP712_TYPES,
  });
}

/** The typed-data payload a wallet signs to authorise the grant. */
export function delegationTypedData(d: DelegationWire, domain: DelegationDomain) {
  return {
    domain,
    types: DELEGATION_EIP712_TYPES,
    primaryType: "Delegation" as const,
    message: delegationMessage(d),
  };
}

/**
 * Assemble the single-caveat grant the Routing flow uses.
 *
 * **`authority` must be `DelegationManager.ROOT_AUTHORITY()`, not zero**, for
 * a root-level delegation (no parent): the vendored Delegation Framework
 * defines the constant as 32 bytes of `0xff`
 * (`DelegationManager.sol:38`), and `redeemDelegations` reverts
 * `InvalidAuthority()` for any other value on a parentless delegation
 * (`DelegationManager.sol:200-201`). An earlier version of this function
 * hardcoded `0x00…00` here — every redemption reverted, silently, since
 * `AnafiRegistry.activateGrant` never validates the authority chain itself;
 * only `DelegationManager.redeemDelegations` does, at actual redemption
 * time. Callers must read the real value fresh from chain (`client.ts`'s
 * `readRootAuthority`, called from `activateGrant`) rather than hardcode it a
 * second time here, the same way this package already reads `engineEncKey`
 * and both EIP-712 domains — one source of truth survives the Delegation
 * Framework ever changing the constant.
 */
export function buildDelegation(params: {
  delegate: Hex;
  delegator: Hex;
  authority: Hex;
  caveatEnforcer: Hex;
  perTxMax: bigint;
  /** The ERC-20 `approve` spenders the grant permits — see
   * {@link enforcerTerms} for why an empty list forbids all approvals and
   * when a swap router belongs here. */
  approveSpenderAllowlist?: readonly Hex[];
  salt: bigint;
}): DelegationWire {
  return {
    delegate: params.delegate,
    delegator: params.delegator,
    authority: params.authority,
    caveats: [{ enforcer: params.caveatEnforcer, terms: enforcerTerms(params.perTxMax, params.approveSpenderAllowlist), args: "0x" }],
    salt: params.salt,
    signature: "0x",
  };
}
