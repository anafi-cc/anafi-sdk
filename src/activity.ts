import { isAddress } from "viem";
import { DECIMAL_INTEGER } from "./decimalInteger";
import type { Hex, RoutingToken } from "./types";

/**
 * `core/common/src/outbox_task.rs::OutboxTaskStatus`'s wire spellings.
 */
export type OutboxTaskStatus =
  | "queued"
  | "in_progress"
  | "delivered"
  | "landed"
  | "failed"
  | "withdrawn"
  | "superseded";

/**
 * `core/common/src/outbox_task.rs::OutboxTaskWaitReason`'s wire spellings.
 */
export type OutboxTaskWaitReason =
  | "insufficient_funds"
  | "grant_inactive_pending"
  | "adapter_delisted_pending"
  | "simulation_reverted"
  | "swap_below_market"
  | "guard_undecided"
  | "fee_above_cap"
  | "in_flight"
  | "nonce_already_used"
  | "deadline_margin"
  | "account_blocked";

/**
 * `core/common/src/outbox_task.rs::RedemptionFailureReason`'s wire spellings.
 */
export type RedemptionFailureReason =
  | "insufficient_funds"
  | "grant_inactive"
  | "adapter_delisted"
  | "window_expired"
  | "swap_below_market"
  | "reverted_on_chain"
  | "wrong_network"
  | "other";

/**
 * One row of a wallet's redemption activity, exactly
 * `core/client/src/api.rs::ActivityItem`'s `camelCase` wire shape.
 *
 * Identity and task status only. The engine's `OutboxAction` behind the row is
 * not served and must not be added here. The route is unauthenticated, so
 * anything on this type is readable by anyone who names a wallet address.
 * The engine's own outbox sequence is held back for the same reason: it runs
 * across every tenant, so it would report the whole platform's redemption
 * count to whoever asked about one wallet. The task's raw redeem digest is
 * held back too. {@link ActivityItem.redemptionId} is the row's identity in
 * their place.
 */
export interface ActivityItem {
  /** The task purpose on the activity route. */
  kind: "payment" | "off_ramp_fee";
  /**
   * An opaque 32-byte id of the task, as `0x`-prefixed lowercase hex: the
   * identity of the row. It stays the same for as long as the engine retains
   * the task and the backend keeps its key. It is unique per task within a
   * wallet, and it carries nothing about any other wallet or the platform.
   * The backend computes it: see `core/backend/src/redemption_id.rs` and the
   * activity route in `core/backend/AGENTS.md`.
   */
  redemptionId: Hex;
  /** The task status that the engine holds. */
  status: OutboxTaskStatus;
  /**
   * The hash the engine holds for the task, else a redeem attempt's hash: the
   * mined one, and for an open task with none the newest in-flight one, else
   * the newest. Absent before any send.
   */
  txHash?: Hex | null;
  /** Unix seconds when the engine enqueued the task. */
  createdAt: number;
  /**
   * Why the task failed, or `null` unless `status` is `failed`. A string
   * outside {@link RedemptionFailureReason} is unknown to a reader.
   */
  failureReason?: RedemptionFailureReason | null;
  /**
   * Why an open task waits, or `null` when it has no reported wait reason.
   * A string outside {@link OutboxTaskWaitReason} is unknown to a reader.
   */
  waitReason?: OutboxTaskWaitReason | null;
  /**
   * The Anafi fee legs of a `landed` task, empty when it paid none; `null`
   * for every other task, and absent from a backend that predates the field.
   * {@link getActivity} checks the shape of the list: a list of a wrong shape
   * reads as `null`, so it costs the fee and not the row.
   */
  fee?: ActivityFeeLeg[] | null;
}

/** One fee leg of a landed task, in the `camelCase` wire shape of `core/client/src/api.rs::ActivityFeeLeg`. */
export interface ActivityFeeLeg {
  /**
   * The token's symbol, or `null` for a contract that this network's token
   * table does not name. Checked only as a string, so a reader treats a
   * symbol outside {@link RoutingToken} as unknown.
   */
  token: RoutingToken | null;
  /** The token contract, or the zero address for the native coin. */
  tokenAddress: Hex;
  /** The raw amount, a decimal integer string. */
  amountRaw: string;
}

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
 * The reader rejects an unknown task `kind`. It checks each `fee` list, sets
 * a malformed one to `null`, and keeps the row.
 */
export async function getActivity(backendUrl: string, aa: Hex, fetchImpl: typeof fetch): Promise<ActivityItem[]> {
  const res = await fetchImpl(`${backendUrl}/api/wallets/${aa}/activity`, {
    signal: AbortSignal.timeout(ACTIVITY_REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`getActivity(${aa}) failed: ${res.status} ${await res.text()}`);
  }
  const items = (await res.json()) as ActivityItem[];
  return items.map((item, index) => dropMalformedActivityFee(readActivityKind(item, index)));
}

/** Keeps a known activity kind and refuses an unknown wire value. */
function readActivityKind(item: ActivityItem, index: number): ActivityItem {
  if (item.kind === "payment" || item.kind === "off_ramp_fee") return item;
  throw new Error(`activity[${index}].kind: expected payment or off_ramp_fee`);
}

/** `item`, with its `fee` set to `null` when the list does not have the wire shape of {@link ActivityFeeLeg}. */
function dropMalformedActivityFee(item: ActivityItem): ActivityItem {
  const fee: unknown = item.fee;
  if (fee === undefined || fee === null || (Array.isArray(fee) && fee.every(isActivityFeeLeg))) return item;
  return { ...item, fee: null };
}

function isActivityFeeLeg(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const leg = value as Record<string, unknown>;
  return (
    (leg.token === null || typeof leg.token === "string") &&
    typeof leg.tokenAddress === "string" &&
    isAddress(leg.tokenAddress, { strict: false }) &&
    typeof leg.amountRaw === "string" &&
    DECIMAL_INTEGER.test(leg.amountRaw)
  );
}
