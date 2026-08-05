import type { Hex } from "./types";

/**
 * One row of a wallet's redemption activity, exactly
 * `core/backend/src/api.rs::ActivityItem`'s `camelCase` wire shape: the engine
 * outbox row as tracked through the backend's broadcast lifecycle.
 *
 * `payload` is the engine's `SignedEngineAction` passed through verbatim — the
 * backend does not interpret it, so this type cannot drift from the engine's
 * action shape by extracting fields that later change.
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
  /** The full `SignedEngineAction`, opaque to this SDK. */
  payload: unknown;
}

/**
 * `GET /api/wallets/:aa/activity` — this wallet's redemption rows, newest
 * first (the backend orders by `seq DESC`; this function does not re-sort).
 */
export async function getActivity(backendUrl: string, aa: Hex, fetchImpl: typeof fetch): Promise<ActivityItem[]> {
  const res = await fetchImpl(`${backendUrl}/api/wallets/${aa}/activity`);
  if (!res.ok) {
    throw new Error(`getActivity(${aa}) failed: ${res.status} ${await res.text()}`);
  }
  return res.json() as Promise<ActivityItem[]>;
}
