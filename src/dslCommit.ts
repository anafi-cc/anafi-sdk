/**
 * The `AnafiDslRegistry.commitDsl` calldata that lands a staged document
 * under the engine's attestation. The call is the registry's own, so every
 * leg builds it here: the account kind only decides how the call reaches the
 * registry. Byte-identical to its twin in `core/client/src/dsl_commit.rs`.
 */
import { encodeFunctionData } from "viem";
import { ANAFI_DSL_REGISTRY_ABI } from "./abi";
import type { Hex } from "./types";

/**
 * Builds the adapter-bound `commitDsl(commitment, validUntil, engineSig, adapter)`
 * calldata of `AnafiDslRegistry`, the one encoding of the commit that every
 * leg sends.
 */
export function buildDslCommitCalldata(params: {
  adapter: Hex;
  commitment: Hex;
  validUntil: bigint;
  engineSig: Hex;
}): Hex {
  return encodeFunctionData({
    abi: ANAFI_DSL_REGISTRY_ABI,
    functionName: "commitDsl",
    args: [params.commitment, params.validUntil, params.engineSig, params.adapter],
  });
}
