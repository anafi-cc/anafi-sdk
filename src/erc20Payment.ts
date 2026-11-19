/**
 * A plain ERC-20 payment: one `transfer` that the payer's own address sends
 * to the token, and the proof that it was made.
 *
 * A payment is not a part of a delegation leg: no adapter and no registry is
 * in it. {@link buildErc20TransferCalldata} is byte-identical to its twin in
 * `core/client/src/erc20_payment.rs`.
 */
import { encodeFunctionData } from "viem";
import { ERC20_TRANSFER_ABI } from "./abi";
import type { Hex } from "./types";

/** Builds the ERC-20 `transfer(to, amount)` calldata, sent to the token, that moves `amount` base units from the sender to `to`. */
export function buildErc20TransferCalldata(to: Hex, amount: bigint): Hex {
  return encodeFunctionData({ abi: ERC20_TRANSFER_ABI, functionName: "transfer", args: [to, amount] });
}
