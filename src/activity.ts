import type { Hex } from "./types";

/**
 * One row of a wallet's redemption activity, exactly
 * `core/client/src/api.rs::ActivityItem`'s `camelCase` wire shape: the engine
 * outbox row as tracked through the backend's broadcast lifecycle.
 *
 * Identity and broadcast state only. The engine's `SignedEngineAction` behind
 * the row is not served and must not be added here — the route is
 * unauthenticated, so anything on this type is readable by anyone who names a
 * wallet address (see that Rust type's own doc).
 */
export interface ActivityItem {
  /** The engine's engine-wide outbox sequence number. */
  seq: number;
  /** Broadcast lifecycle: `pending` | `submitted` | `confirmed` | `failed`. */
  status: string;
  /** The `redeemAsEngine` submission hash; absent until submitted. */
  txHash?: Hex;
  /** Unix seconds when the backend persisted the pulled item. */
  createdAt: number;
}

/**
 * Liveness backstop for this request, matching `client.ts`'s `postJson`.
 *
 * `fetch` has no timeout of its own, and this is the one request in the
 * package that a caller polls: both activity feeds guard their poll with an
 * `inFlight` flag whose `finally` waits on this very await, so a request that
 * never settles leaves the flag raised forever. Every later tick then returns
 * early, no `catch` fires, no error renders, and the panel freezes on stale
 * rows while still reporting itself live. A read that cannot answer must
 * therefore fail rather than hang.
 */
const REQUEST_TIMEOUT_MS = 180_000;

/**
 * `GET /api/wallets/:aa/activity` — this wallet's redemption rows, newest
 * first (the backend orders by `seq DESC`; this function does not re-sort).
 */
export async function getActivity(backendUrl: string, aa: Hex, fetchImpl: typeof fetch): Promise<ActivityItem[]> {
  const res = await fetchImpl(`${backendUrl}/api/wallets/${aa}/activity`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) {
    throw new Error(`getActivity(${aa}) failed: ${res.status} ${await res.text()}`);
  }
  return res.json() as Promise<ActivityItem[]>;
}
