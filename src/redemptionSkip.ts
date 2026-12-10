/**
 * The owner's skip of one payment: the sign-in resource that binds the skip
 * to one wallet and one redemption, the refusal codes the backend answers,
 * and the result that `AnafiClient.skipRedemption` returns.
 */
import { isOutboxTaskStatus, type OutboxTaskStatus, type OutboxTaskWithdrawalCause } from "./activity";
import type { Hex } from "./types";

/** How long the client waits for the answer to a skip request before it stops waiting. */
export const REDEMPTION_SKIP_REQUEST_TIMEOUT_MS = 30_000;

/**
 * The SIWE resource of a skip sign-in:
 * `urn:anafi:redemption-skip:<aa>:<redemptionId>`, both as lowercase
 * `0x`-prefixed hex. It names one wallet and one redemption, so a sign-in
 * with it binds the skip to that payment alone.
 */
export function redemptionSkipSiweResourceUri(aa: Hex, redemptionId: Hex): string {
  return `urn:anafi:redemption-skip:${aa.toLowerCase()}:${redemptionId.toLowerCase()}`;
}

/**
 * Why the engine refused a skip. `unknown_redemption`: the wallet has no
 * task with this redemption id (HTTP 404). `not_skippable`: the task is not
 * in a state that the owner can skip (HTTP 409). `transaction_exists`: the
 * task has a redeem transaction already, which can still land (HTTP 409).
 */
export type RedemptionSkipRefusalCode = "unknown_redemption" | "not_skippable" | "transaction_exists";

const REDEMPTION_SKIP_REFUSAL_CODES: readonly RedemptionSkipRefusalCode[] = [
  "unknown_redemption",
  "not_skippable",
  "transaction_exists",
];

/** A refusal body of the skip route: the refusal code, and the task status at the refusal or `null`. */
export interface RedemptionSkipRefusal {
  code: RedemptionSkipRefusalCode;
  currentStatus: OutboxTaskStatus | null;
}

/** The result of a skip that the engine applied, or that it found applied already. */
export interface RedemptionSkipResult {
  /** The task status after the skip, normally `withdrawn`. */
  status: OutboxTaskStatus;
  /** Why the engine withdrew the task, or `null` when the task is not withdrawn. */
  withdrawalCause: OutboxTaskWithdrawalCause | null;
}

/**
 * Reads the body of a 404 or a 409 answer of the skip route as a
 * {@link RedemptionSkipRefusal}, or returns `null` when the body is not a
 * refusal: not JSON, an unknown code, or a status that is neither a known
 * task status nor `null`.
 */
export function readRedemptionSkipRefusal(responseText: string): RedemptionSkipRefusal | null {
  let body: unknown;
  try {
    body = JSON.parse(responseText);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null) return null;
  const { code, status } = body as Record<string, unknown>;
  if (!(REDEMPTION_SKIP_REFUSAL_CODES as readonly unknown[]).includes(code)) return null;
  if (status !== null && !isOutboxTaskStatus(status)) return null;
  return { code: code as RedemptionSkipRefusalCode, currentStatus: status };
}
