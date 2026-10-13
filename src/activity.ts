import type { Hex } from "./types";

/**
 * One row of a wallet's redemption activity, exactly
 * `core/client/src/api.rs::ActivityItem`'s `camelCase` wire shape: the engine
 * outbox row as tracked through the backend's broadcast lifecycle.
 *
 * Identity and broadcast state only. The engine's `OutboxAction` behind
 * the row is not served and must not be added here — the route is
 * unauthenticated, so anything on this type is readable by anyone who names a
 * wallet address (see that Rust type's own doc). The engine's own outbox
 * sequence is held back for the same reason: it runs across every tenant, so it
 * would report the whole platform's redemption count to whoever asked about one
 * wallet.
 */
export interface ActivityItem {
  /**
   * Which redemption this is for its own wallet, counted from 1 in the engine's
   * enqueue order. Carries no information about any other wallet.
   */
  walletRedemptionNumber: number;
  /** Broadcast lifecycle: `pending` | `submitted` | `confirmed` | `failed`. */
  status: string;
  /** The `redeemAsEngine` submission hash; absent until submitted. */
  txHash?: Hex;
  /** Unix seconds when the backend persisted the pulled item. */
  createdAt: number;
  /**
   * Why a `failed` redemption failed, as a closed code; `null` on every other
   * row and on a failed row the backend recorded no reason for, and absent
   * from a backend that predates the field. The value is cast off the wire rather than checked, so a reader that
   * decides with it treats a string outside {@link RedemptionFailureReason}
   * as unknown.
   */
  failureReason?: RedemptionFailureReason | null;
}

/**
 * `core/client/src/api.rs::RedemptionFailureReason`'s wire spellings, the
 * closed set of reasons a redemption can have failed for.
 */
export type RedemptionFailureReason = "insufficient_funds" | "grant_inactive" | "adapter_delisted" | "window_expired" | "swap_below_market" | "reverted_on_chain" | "dropped" | "wrong_network" | "other";

/**
 * How long this request gets before it is abandoned.
 *
 * `fetch` has no timeout of its own, and this is the one request in the
 * package that a caller polls: both activity feeds guard their poll with an
 * `inFlight` flag whose `finally` waits on this very await, so a request that
 * never settles leaves the flag raised forever. Every later tick then returns
 * early, no `catch` fires, no error renders, and the panel freezes on stale
 * rows while still reporting itself live. A read that cannot answer must
 * therefore fail rather than hang.
 *
 * Seconds, and deliberately **not** `client.ts`'s `REQUEST_TIMEOUT_MS`. That
 * one is sized for `.../submit`, which waits on a real receipt and may
 * legitimately take minutes; this reads a handful of rows the backend already
 * holds, with no chain wait behind it. Borrowing the submit-path bound left
 * the guard nearly inert — at a poll every couple of seconds a wedged request
 * showed stale rows and no error for the better part of a hundred ticks, which
 * is the hang the bound exists to end. A few ticks' worth is long enough that
 * ordinary slowness never trips it and short enough that a stuck feed says so.
 *
 * Exported so a caller's poll interval and this can be compared rather than
 * guessed at, and so the "small multiple of a tick" claim above is testable.
 */
export const ACTIVITY_REQUEST_TIMEOUT_MS = 10_000;

/**
 * `GET /api/wallets/:aa/activity` — this wallet's redemption rows, newest
 * first (the backend orders by `seq DESC`; this function does not re-sort).
 */
export async function getActivity(backendUrl: string, aa: Hex, fetchImpl: typeof fetch): Promise<ActivityItem[]> {
  const res = await fetchImpl(`${backendUrl}/api/wallets/${aa}/activity`, { signal: AbortSignal.timeout(ACTIVITY_REQUEST_TIMEOUT_MS) });
  if (!res.ok) {
    throw new Error(`getActivity(${aa}) failed: ${res.status} ${await res.text()}`);
  }
  return res.json() as Promise<ActivityItem[]>;
}
