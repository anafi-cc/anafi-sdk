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
 * the caller knows the account has code at the block.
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
   * Whether a write or an earlier read proved code at the account at or below
   * `block`. Only then is an empty answer read as a node behind `block`.
   */
  accountHasCode?: boolean;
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
 * It does not loop. The reads pinned at `floor` do the waiting.
 */
export async function resolveReadBlock(publicClient: Pick<AdapterPublicClient, "getBlockNumber">, floor: bigint | null): Promise<bigint> {
  const head = await publicClient.getBlockNumber({ cacheTime: 0 });
  return floor !== null && floor > head ? floor : head;
}

/**
 * Runs `read` at `at`. Without `at` it reads once at the latest block, and with
 * a bare block it reads once at that block.
 *
 * With {@link BlockReadOptions} it applies the retry rule: after an answer
 * that is a JSON-RPC error, or an empty answer (`isEmptyAnswer`, or viem's
 * zero-data error) where `accountHasCode` holds, it waits a backoff and asks
 * again. It stops with the last failure once the deadline passes or the signal
 * aborts. A contract revert that carries data, and any other failure, such as
 * a malformed answer, end the read at once.
 */
export async function readAtBlock<Answer>(
  at: bigint | BlockReadOptions | undefined,
  read: (blockNumber: bigint | undefined) => Promise<Answer>,
  isEmptyAnswer?: (answer: Answer) => boolean,
): Promise<Answer> {
  if (at === undefined || typeof at === "bigint") return read(at);
  const { block, deadline, signal, accountHasCode = false } = at;
  if (signal?.aborted) throw signal.reason;
  let backoffMs = FIRST_RETRY_BACKOFF_MS;
  for (;;) {
    let lastFailure: unknown;
    try {
      const answer = await read(block);
      if (!(accountHasCode && isEmptyAnswer?.(answer))) return answer;
      lastFailure = new Error(`the node answered empty at block ${block}, where the account has code`);
    } catch (error) {
      const failure = classifyPinnedReadFailure(error);
      if (failure === "final" || (failure === "empty" && !accountHasCode)) throw error;
      lastFailure = error;
    }
    const waitMs = Math.min(backoffMs, deadline - Date.now());
    if (waitMs <= 0 || signal?.aborted) throw lastFailure;
    await sleepUnlessAborted(waitMs, signal);
    if (signal?.aborted) throw lastFailure;
    backoffMs = Math.min(backoffMs * 2, MAX_RETRY_BACKOFF_MS);
  }
}

/**
 * What a failed pinned read says about the node that answered:
 * - `behind` — a JSON-RPC error answer, or an HTTP failure of the request;
 * - `empty` — viem's zero-data error, an empty answer to a contract call;
 * - `final` — a revert that carries data, or anything else.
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
    if (typeof code === "number" || name === "HttpRequestError") behind = true;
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
