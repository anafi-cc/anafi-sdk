/**
 * A plain ERC-20 payment: one `transfer` that the payer's own address sends
 * to the token, and the proof that it was made.
 *
 * A payment is not a part of a delegation leg: no adapter and no registry is
 * in it. {@link buildErc20TransferCalldata} is byte-identical to its twin in
 * `core/client/src/erc20_payment.rs`.
 */
import { encodeFunctionData, pad, toEventSelector } from "viem";
import { ERC20_TRANSFER_ABI } from "./abi";
import type { Hex } from "./types";

/** Builds the ERC-20 `transfer(to, amount)` calldata, sent to the token, that moves `amount` base units from the sender to `to`. */
export function buildErc20TransferCalldata(to: Hex, amount: bigint): Hex {
  return encodeFunctionData({ abi: ERC20_TRANSFER_ABI, functionName: "transfer", args: [to, amount] });
}

/** One log of a mined transaction: its emitter, its topics and its data. */
export interface TransactionLog {
  address: Hex;
  topics: readonly Hex[];
  data: Hex;
}

/** The transfer that a payment must make: `amount` base units of `token` from `from` to `to`. */
export interface Erc20PaymentTransfer {
  token: Hex;
  from: Hex;
  to: Hex;
  amount: bigint;
}

/** Topic 0 of the ERC-20 `Transfer(address,address,uint256)` event. */
const ERC20_TRANSFER_EVENT_TOPIC = toEventSelector("Transfer(address,address,uint256)");

/** The length of one 32-byte word as a hex string: `0x` and 64 characters. */
const ONE_WORD_HEX_LENGTH = 66;

/**
 * Whether `logs` hold the `Transfer` event that `transfer.token` emits for
 * exactly `transfer`: the same sender, the same recipient and the same
 * amount. Addresses compare without regard to case.
 *
 * This event is the proof of a payment. A successful receipt alone is not:
 * a wallet can replace a pending transfer by a cancel transaction with the
 * same nonce, and that transaction also succeeds.
 */
export function logsHoldErc20Transfer(logs: readonly TransactionLog[], transfer: Erc20PaymentTransfer): boolean {
  const fromTopic = pad(transfer.from).toLowerCase();
  const toTopic = pad(transfer.to).toLowerCase();
  return logs.some((log) => {
    if (log.topics.length !== 3) return false;
    const [eventTopic, fromLogTopic, toLogTopic] = log.topics;
    return (
      log.address.toLowerCase() === transfer.token.toLowerCase() &&
      eventTopic?.toLowerCase() === ERC20_TRANSFER_EVENT_TOPIC &&
      fromLogTopic?.toLowerCase() === fromTopic &&
      toLogTopic?.toLowerCase() === toTopic &&
      log.data.length === ONE_WORD_HEX_LENGTH &&
      BigInt(log.data) === transfer.amount
    );
  });
}
