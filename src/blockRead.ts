/**
 * Chain reads pinned at one block, and the retry rule that makes a node
 * behind that block wait rather than answer.
 *
 * A load-balanced RPC can send consecutive calls to different nodes, so a read
 * made right after a write can reach a node that has not seen the write yet. A
 * read pinned at the write's block cannot take that node's old state as the
 * chain's answer: a node below the block answers with a JSON-RPC error, which
 * {@link readAtBlock} asks again until its deadline. Some proxies answer an
 * empty value in place of the error; that answer counts as "behind" only where
 * the caller knows the read's target has code at the block.
 */
import type { AdapterPublicClient } from "./adapters";

/**
 * How one read is pinned: the block it reads at, and the bounds of the retry
 * rule that {@link readAtBlock} applies to it.
 */
export interface BlockReadOptions {
  /** The block every attempt reads at. */
  block: bigint;
  /** The wall-clock time, in `Date.now()` milliseconds, after which no new attempt starts. */
  deadline: number;
  /** Stops the retries when it aborts. */
  signal?: AbortSignal;
  /**
   * Whether the read's target is known to have code at or below `block`: an
   * account that a write or an earlier read proved code at, or a deployed
   * contract that the read calls. Only then is an empty answer read as a node
   * behind `block`.
   */
  targetHasCode?: boolean;
}

/** The wait after the first failed attempt; each later wait doubles it, up to {@link MAX_RETRY_BACKOFF_MS}. */
const FIRST_RETRY_BACKOFF_MS = 1_000;
/** The longest wait between two attempts of one pinned read. */
const MAX_RETRY_BACKOFF_MS = 3_000;
/** How deep {@link classifyPinnedReadFailure} follows an error's `cause` chain. */
const MAX_CAUSE_DEPTH = 16;

/**
 * Chooses the block a read pinned after `floor` uses: this client's chain tip,
 * read once and uncached, or `floor` when the node that answered is below it.
 * It does not loop. The reads pinned at `floor` do the waiting. With `bounds`,
 * the tip read stops at their deadline or abort, even while it is pending.
 */
export async function resolveReadBlock(
  publicClient: Pick<AdapterPublicClient, "getBlockNumber">,
  floor: bigint | null,
  bounds?: Pick<BlockReadOptions, "deadline" | "signal">,
): Promise<bigint> {
  let head: bigint;
  if (bounds === undefined) {
    head = await publicClient.getBlockNumber({ cacheTime: 0 });
  } else {
    if (bounds.signal?.aborted || Date.now() >= bounds.deadline) throw boundsStopReason(bounds, "the tip read");
    const settled = await settleWithinBounds(publicClient.getBlockNumber({ cacheTime: 0 }), bounds);
    if (!settled.inTime) throw boundsStopReason(bounds, "the tip read");
    head = settled.value;
  }
  return floor !== null && floor > head ? floor : head;
}

/**
 * Runs `read` at `at`. Without `at` it reads once at the latest block, and with
 * a bare block it reads once at that block.
 *
 * With {@link BlockReadOptions} it applies the retry rule: after an answer
 * that is a JSON-RPC error, or an empty answer (`isEmptyAnswer`, or viem's
 * zero-data error) where `targetHasCode` holds, it waits a backoff and asks
 * again. No attempt starts at or after the deadline or after the signal
 * aborted, and an attempt still pending then, or answering later, ends the
 * read: it stops with the last failure, or with the deadline or the abort
 * where no attempt failed. A contract revert that carries data, and any other
 * failure, such as a malformed answer, end the read at once.
 */
export async function readAtBlock<Answer>(
  at: bigint | BlockReadOptions | undefined,
  read: (blockNumber: bigint | undefined) => Promise<Answer>,
  isEmptyAnswer?: (answer: Answer) => boolean,
): Promise<Answer> {
  if (at === undefined || typeof at === "bigint") return read(at);
  const { block, deadline, signal, targetHasCode = false } = at;
  const what = `the read at block ${block}`;
  let lastFailure: unknown;
  let backoffMs = FIRST_RETRY_BACKOFF_MS;
  for (;;) {
    if (signal?.aborted || Date.now() >= deadline) throw lastFailure ?? boundsStopReason(at, what);
    let attempt: SettledWithinBounds<Answer> | null = null;
    try {
      attempt = await settleWithinBounds(read(block), at);
    } catch (error) {
      const failure = classifyPinnedReadFailure(error);
      if (failure === "final" || (failure === "empty" && !targetHasCode)) throw error;
      lastFailure = error;
    }
    if (attempt !== null) {
      if (!attempt.inTime) throw lastFailure ?? boundsStopReason(at, what);
      if (!(targetHasCode && isEmptyAnswer?.(attempt.value))) return attempt.value;
      lastFailure = new Error(`the node answered empty at block ${block}, where the target has code`);
    }
    const waitMs = Math.min(backoffMs, deadline - Date.now());
    if (waitMs <= 0) throw lastFailure;
    await sleepUnlessAborted(waitMs, signal);
    backoffMs = Math.min(backoffMs * 2, MAX_RETRY_BACKOFF_MS);
  }
}

/** One bounded wait's outcome: its answer when it came before the deadline and the abort, else none. */
export type SettledWithinBounds<Answer> = { inTime: true; value: Answer } | { inTime: false };

/**
 * Settles with `work`'s answer when it arrives before `bounds`' deadline and
 * abort, and with `inTime: false` as soon as either comes first, `work` still
 * pending. A rejection before them rejects; anything `work` does later is
 * ignored.
 */
export function settleWithinBounds<Answer>(
  work: Promise<Answer>,
  bounds: Pick<BlockReadOptions, "deadline" | "signal">,
): Promise<SettledWithinBounds<Answer>> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      cleanUp();
      resolve({ inTime: false });
    };
    const timer = setTimeout(stop, Math.max(0, bounds.deadline - Date.now()));
    bounds.signal?.addEventListener("abort", stop, { once: true });
    const cleanUp = () => {
      clearTimeout(timer);
      bounds.signal?.removeEventListener("abort", stop);
    };
    work.then(
      (value) => {
        cleanUp();
        resolve(Date.now() >= bounds.deadline || bounds.signal?.aborted ? { inTime: false } : { inTime: true, value });
      },
      (error: unknown) => {
        cleanUp();
        reject(error);
      },
    );
  });
}

/** Why a bounded read stopped with no failure of its own: the signal's reason, or the deadline. */
function boundsStopReason(bounds: Pick<BlockReadOptions, "deadline" | "signal">, what: string): unknown {
  return bounds.signal?.aborted ? bounds.signal.reason : new Error(`${what} passed its deadline`);
}

/**
 * What a failed pinned read says about the node that answered:
 * - `behind` — a JSON-RPC error answer, the shape a node gives for a block it
 *   has not reached;
 * - `empty` — viem's zero-data error, an empty answer to a contract call;
 * - `final` — a revert that carries data, or anything else, such as a body
 *   that is not JSON (viem's `HttpRequestError` over a `SyntaxError`).
 *
 * It reads the error names viem gives its error classes, rather than
 * `instanceof`, so an error from another copy of viem classifies the same.
 */
function classifyPinnedReadFailure(error: unknown): "behind" | "empty" | "final" {
  let behind = false;
  let link: unknown = error;
  for (let depth = 0; typeof link === "object" && link !== null && depth < MAX_CAUSE_DEPTH; depth += 1) {
    const { name, raw, code } = link as { name?: unknown; raw?: unknown; code?: unknown };
    if (name === "ContractFunctionRevertedError" && typeof raw === "string" && raw !== "0x") return "final";
    if (name === "ContractFunctionZeroDataError" || name === "AbiDecodingZeroDataError") return "empty";
    if (name === "HttpRequestError") return "final";
    if (typeof code === "number") behind = true;
    link = (link as { cause?: unknown }).cause;
  }
  return behind ? "behind" : "final";
}

/** Resolves after `ms` milliseconds, or as soon as `signal` aborts. */
function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}
