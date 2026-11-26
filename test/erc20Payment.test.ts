import { numberToHex, pad, toEventSelector } from "viem";
import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import {
  buildErc20TransferCalldata,
  logsHoldErc20Transfer,
  type Erc20PaymentTransfer,
  type TransactionLog,
} from "../src/erc20Payment";
import type { Hex } from "../src/types";

/** The token of the payment that the tests look for. */
const USDC = `0x${"c1".repeat(20)}` as Hex;
/** Another token, whose `Transfer` event does not prove a USDC payment. */
const USDT0 = `0x${"c2".repeat(20)}` as Hex;
/** The address that sends the payment. */
const PAYER = `0x${"ee".repeat(20)}` as Hex;
/** The address that receives the payment. */
const PAYEE = `0x${"44".repeat(20)}` as Hex;
/** An address that is neither the payer nor the payee. */
const OTHER = `0x${"55".repeat(20)}` as Hex;

/** The log that `token` emits for `Transfer(from, to, amount)`. */
function buildTransferLog(token: Hex, from: Hex, to: Hex, amount: bigint): TransactionLog {
  return {
    address: token,
    topics: [toEventSelector("Transfer(address,address,uint256)"), pad(from), pad(to)],
    data: numberToHex(amount, { size: 32 }),
  };
}

/** The payment that each test below looks for: 10 USDC from the payer to the payee. */
const PAYMENT: Erc20PaymentTransfer = { token: USDC, from: PAYER, to: PAYEE, amount: 10_000_000n };

describe("ERC-20 payment calldata", () => {
  /** The transfer calldata equals the bytes that the Rust client builds. */
  it("buildErc20TransferCalldata reproduces erc20TransferCall", () => {
    const vector = vectors.erc20TransferCall;
    expect(buildErc20TransferCalldata(vector.to as Hex, BigInt(vector.amount))).toBe(vector.expected);
  });
});

describe("logsHoldErc20Transfer", () => {
  /** The exact event of the payment is the proof, also among other logs. */
  it("finds the transfer among other logs", () => {
    const logs = [
      buildTransferLog(USDT0, PAYER, PAYEE, 10_000_000n),
      buildTransferLog(USDC, PAYER, PAYEE, 10_000_000n),
    ];
    expect(logsHoldErc20Transfer(logs, PAYMENT)).toBe(true);
  });

  /** Hex case does not change the answer: a node can return a checksummed emitter. */
  it("compares addresses without regard to case", () => {
    const upperToken = `0x${"C1".repeat(20)}` as Hex;
    expect(logsHoldErc20Transfer([buildTransferLog(upperToken, PAYER, PAYEE, 10_000_000n)], PAYMENT)).toBe(true);
  });

  /** A receipt with no logs, such as the receipt of a cancel transaction, proves nothing. */
  it("answers false for no logs", () => {
    expect(logsHoldErc20Transfer([], PAYMENT)).toBe(false);
  });

  /** Each field of the event must match: the token, the payer, the payee and the amount. */
  it.each([
    ["another token", buildTransferLog(USDT0, PAYER, PAYEE, 10_000_000n)],
    ["another payer", buildTransferLog(USDC, OTHER, PAYEE, 10_000_000n)],
    ["another payee", buildTransferLog(USDC, PAYER, OTHER, 10_000_000n)],
    ["a lower amount", buildTransferLog(USDC, PAYER, PAYEE, 9_999_999n)],
    ["a higher amount", buildTransferLog(USDC, PAYER, PAYEE, 10_000_001n)],
  ])("answers false for %s", (_label, log) => {
    expect(logsHoldErc20Transfer([log], PAYMENT)).toBe(false);
  });

  /** An `Approval` log has the same shape, with another first topic. */
  it("answers false for another event of the same shape", () => {
    const approval: TransactionLog = {
      ...buildTransferLog(USDC, PAYER, PAYEE, 10_000_000n),
      topics: [toEventSelector("Approval(address,address,uint256)"), pad(PAYER), pad(PAYEE)],
    };
    expect(logsHoldErc20Transfer([approval], PAYMENT)).toBe(false);
  });

  /** A log with no data, or with data that is not one 32-byte word, has no amount to read. */
  it("answers false for data that is not one 32-byte word", () => {
    const log = buildTransferLog(USDC, PAYER, PAYEE, 10_000_000n);
    expect(logsHoldErc20Transfer([{ ...log, data: "0x" }], PAYMENT)).toBe(false);
    expect(logsHoldErc20Transfer([{ ...log, data: `${log.data}00` as Hex }], PAYMENT)).toBe(false);
  });
});
