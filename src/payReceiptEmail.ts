import { responseRecord } from "./responseRecord";
import type { Hex } from "./types";

/** Which payment of the pay page a receipt is for. */
export type PayMode = "once" | "monthly";

/** The facts of one payment that `sendPayReceiptEmail` sends in its receipt request. */
export interface PayReceiptEmailParams {
  /** The recipient address; the request carries it with no change. */
  email: string;
  /** The transaction of the payment. */
  txHash: Hex;
  /** The wallet that paid. */
  payer: Hex;
  /** The address that got the payment. */
  payee: Hex;
  /** The ERC-20 contract of the payment. */
  token: Hex;
  /** The amount in base units of `token`. */
  amount: bigint;
  /** Which payment the receipt is for. */
  mode: PayMode;
}

/** The backend's result of one pay receipt request, as `core/client/src/api.rs` serializes it. */
export type PayReceiptEmailOutcome =
  | { kind: "sent" }
  | { kind: "already_requested" }
  | { kind: "invalid_email" }
  | { kind: "token_not_accepted" }
  | { kind: "payment_not_found" }
  | { kind: "payment_too_old" }
  | { kind: "monthly_setup_not_found" }
  | { kind: "retry_after"; seconds: number }
  | { kind: "mail_not_configured" }
  | { kind: "not_sent" };

/** The outcome kinds that carry no field. */
const FIELDLESS_OUTCOME_KINDS = [
  "sent",
  "already_requested",
  "invalid_email",
  "token_not_accepted",
  "payment_not_found",
  "payment_too_old",
  "monthly_setup_not_found",
  "mail_not_configured",
  "not_sent",
] as const;

/**
 * Builds the JSON body of `POST /api/pay/receipt_email`, the `PayReceiptEmailRequest` of `core/client/src/api.rs`.
 * Throws when `amount` is 0 or less, or when `mode` is not a `PayMode`.
 */
export function payReceiptEmailRequestBody(params: PayReceiptEmailParams): Record<string, string> {
  if (params.amount <= 0n) throw new Error("pay receipt amount must be above 0");
  if (params.mode !== "once" && params.mode !== "monthly")
    throw new Error(`unknown pay mode ${JSON.stringify(params.mode)}`);
  return {
    email: params.email,
    txHash: params.txHash,
    payer: params.payer,
    payee: params.payee,
    token: params.token,
    amountRaw: params.amount.toString(),
    mode: params.mode,
  };
}

/** Reads the reply of a pay receipt request; a reply of any other shape throws. */
export function readPayReceiptEmailReply(value: unknown): PayReceiptEmailOutcome {
  const body = responseRecord(value, "pay receipt reply");
  const outcome = responseRecord(body.outcome, "pay receipt reply.outcome");
  const kind = outcome.kind;
  if (kind === "retry_after") {
    const seconds = outcome.seconds;
    if (!Number.isSafeInteger(seconds) || Number(seconds) < 0)
      throw new Error("retry_after.seconds: expected a non-negative integer");
    return { kind, seconds: Number(seconds) };
  }
  const fieldless = FIELDLESS_OUTCOME_KINDS.find((candidate) => candidate === kind);
  if (fieldless === undefined) throw new Error(`pay receipt reply: unknown outcome ${JSON.stringify(kind)}`);
  return { kind: fieldless };
}
