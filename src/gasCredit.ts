import { encodeFunctionData, type PublicClient } from "viem";
import { ANAFI_GAS_CREDIT_ABI } from "./abi";
import type { Hex } from "./types";

/** Reads the unclaimed gas credit of `payee` for `token` from one adapter. */
export async function readGasCredit(params: {
  publicClient: PublicClient;
  adapter: Hex;
  payee: Hex;
  token: Hex;
}): Promise<bigint> {
  return params.publicClient.readContract({
    address: params.adapter,
    abi: ANAFI_GAS_CREDIT_ABI,
    functionName: "gasCredit",
    args: [params.payee, params.token],
  });
}

/** Encodes `claimGasCredit(token, to)` for a call from the credited account. */
export function buildClaimGasCreditCalldata(token: Hex, to: Hex): Hex {
  return encodeFunctionData({
    abi: ANAFI_GAS_CREDIT_ABI,
    functionName: "claimGasCredit",
    args: [token, to],
  });
}
