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

/**
 * Why an owner operation stopped before a wallet request: the caller's
 * signal was aborted, or the wallet is no longer on the chain or on the
 * account that the operation was started for.
 */
export type OwnerRequestStopReason = "cancelled" | "wallet_on_other_chain" | "wallet_on_other_account";

/**
 * Thrown by a wallet client that saw the caller's signal aborted before it
 * asked the wallet. No request reached the wallet.
 */
export class OwnerRequestCancelledError extends Error {
  constructor() {
    super("the caller cancelled the request before the wallet was asked");
    this.name = "OwnerRequestCancelledError";
  }
}

/** What `AnafiClient.sendErc20Payment` sends: `amount` base units of `token` from `payer` to `payee`. */
export interface SendErc20PaymentParams {
  payer: Hex;
  token: Hex;
  payee: Hex;
  amount: bigint;
  /**
   * The lowest block in which a receipt can prove this payment: the block
   * after the chain tip that the caller read before the request. A receipt
   * in a lower block is of an older transaction, and the outcome is then
   * `receipt_below_lowest_block`.
   */
  lowestPaymentBlock: bigint;
  /** Stops the operation before its wallet request once it is aborted. It does not stop a submitted transaction. */
  signal?: AbortSignal;
  /**
   * Runs just before the wallet is asked. An abort of `signal` from inside it
   * still stops the request. A thrown callback does not stop the payment.
   */
  onRequested?: () => void;
  /**
   * Runs with the hash that the wallet returned, before the receipt wait. It
   * never runs for an answer that is not a 32-byte hex hash. A thrown
   * callback does not stop the payment.
   */
  onSubmitted?: (txHash: Hex) => void;
}

/**
 * What became of a payment request. `txHash` is the hash of the transaction
 * that was mined, which differs from the submitted hash when the wallet
 * replaced the transaction.
 *
 * - `paid`: the mined transaction succeeded and its logs hold the payment's
 *   `Transfer` event, also when the wallet reported a cancel replacement.
 * - `cancelled_in_wallet`: the wallet replaced the transfer by a cancel
 *   whose receipt holds no such event.
 * - `reverted`: the mined transaction reverted.
 * - `mined_without_transfer`: the mined transaction succeeded and holds no
 *   such event.
 * - `receipt_below_lowest_block`: the receipt is in `blockNumber`, below the
 *   lowest payment block, so it proves nothing about this request. This
 *   never means that the payment was not made.
 * - `stopped_before_request`: the wallet was not asked.
 */
export type Erc20PaymentOutcome =
  | { kind: "paid"; txHash: Hex; blockNumber: bigint }
  | { kind: "cancelled_in_wallet"; txHash: Hex }
  | { kind: "reverted"; txHash: Hex }
  | { kind: "mined_without_transfer"; txHash: Hex }
  | { kind: "receipt_below_lowest_block"; txHash: Hex; blockNumber: bigint }
  | { kind: "stopped_before_request"; reason: OwnerRequestStopReason };

/** What `AnafiClient.readErc20PaymentTransactionState` reads: the transaction `txHash` of a payment of `amount` base units of `token` from `payer` to `payee`. */
export interface ReadErc20PaymentTransactionStateParams {
  txHash: Hex;
  token: Hex;
  payer: Hex;
  payee: Hex;
  amount: bigint;
  /**
   * The lowest block in which a receipt can prove the payment: the block
   * after the chain tip that the caller read before the payment request. A
   * receipt in a lower block answers `receipt_below_lowest_block`.
   */
  lowestPaymentBlock: bigint;
}

/**
 * What the chain shows of the transaction of a payment now. `txHash` is the
 * hash of the mined transaction that the receipt names.
 *
 * - `paid`: the receipt is successful and holds the payment's `Transfer`
 *   event; `blockNumber` is the block of the receipt.
 * - `reverted`: the transaction reverted.
 * - `mined_without_transfer`: the receipt is successful and holds no such event.
 * - `receipt_below_lowest_block`: the receipt is in `blockNumber`, below the
 *   lowest payment block, so it proves nothing about the payment. This never
 *   means that the payment was not made.
 * - `pending`: the node knows the transaction and has no receipt for it.
 * - `not_found`: the node knows neither the transaction nor a receipt. A
 *   transaction that the wallet replaced never gets a receipt under its hash.
 */
export type Erc20PaymentTransactionState =
  | { kind: "paid"; txHash: Hex; blockNumber: bigint }
  | { kind: "reverted"; txHash: Hex }
  | { kind: "mined_without_transfer"; txHash: Hex }
  | { kind: "receipt_below_lowest_block"; txHash: Hex; blockNumber: bigint }
  | { kind: "pending" }
  | { kind: "not_found" };

/**
 * The most blocks that one scan for the transfers of a payment reads, in one
 * `eth_getLogs` call. A caller goes on from the end of a scan that did not
 * reach the tip.
 */
export const ERC20_PAYMENT_TRANSFER_SCAN_MAX_BLOCKS = 2_000n;

/** What `AnafiClient.scanErc20PaymentTransfers` looks for: each `Transfer(payer, payee, amount)` of `token`, from `fromBlock` on. */
export interface ScanErc20PaymentTransfersParams {
  token: Hex;
  payer: Hex;
  payee: Hex;
  amount: bigint;
  fromBlock: bigint;
}

/** Where one `Transfer` event of a payment is: its transaction, its block and its index in that block. */
export interface Erc20PaymentTransferLocation {
  txHash: Hex;
  blockNumber: bigint;
  logIndex: number;
}

/**
 * The result of one scan: each matching transfer, oldest first, read up to
 * and including `toBlock`. `reachedTip` is false when the scan stopped at
 * {@link ERC20_PAYMENT_TRANSFER_SCAN_MAX_BLOCKS} below the tip.
 */
export interface Erc20PaymentTransferScan {
  transfers: Erc20PaymentTransferLocation[];
  toBlock: bigint;
  reachedTip: boolean;
}
