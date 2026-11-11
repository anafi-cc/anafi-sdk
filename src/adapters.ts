import { keccak256 } from "viem";
import { ANAFI_REGISTRY_ABI, ANAFI_SAFE_ADAPTER_ABI, SAFE_ABI } from "./abi";
import { readAtBlock, type BlockReadOptions } from "./blockRead";
import type { Hex } from "./types";

/** Configured adapter rows for one chain. */
export interface DelegationAdapters {
  safe?: Hex;
}

/** Chain reads required by adapter discovery and account classification. */
export interface AdapterPublicClient {
  readContract(args: {
    address: Hex;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
    blockNumber?: bigint;
  }): Promise<unknown>;
  /** The code at `address`. viem answers `undefined` for `0x`, and passes a proxy's `null` through. */
  getCode(args: { address: Hex; blockNumber?: bigint }): Promise<Hex | null | undefined>;
  /**
   * The chain tip. Every snapshot read passes `cacheTime: 0`: viem otherwise
   * answers from a cache of up to its polling interval, and a snapshot pinned
   * to that stale tip misses a write that has just landed — a Safe provisioned
   * a second ago classifies as codeless.
   */
  getBlockNumber(args?: { cacheTime?: number }): Promise<bigint>;
}

function sameAddress(left: Hex, right: Hex): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * Whether a `getCode` answer says the address has no code: `0x`, viem's
 * `undefined` for it, or the `null` some proxies answer.
 */
export function isEmptyCode(code: Hex | null | undefined): code is "0x" | null | undefined {
  return code === undefined || code === null || code === "0x";
}

/**
 * Intersects the registry's live list with the configured kind table, read at
 * `at` (see {@link readAtBlock}); the latest block without it.
 */
export async function readLiveConfiguredAdapters(
  publicClient: AdapterPublicClient,
  registry: Hex,
  configured: DelegationAdapters,
  at?: bigint | BlockReadOptions,
): Promise<DelegationAdapters> {
  const listed = (await readAtBlock(at, (blockNumber) =>
    publicClient.readContract({
      address: registry,
      abi: ANAFI_REGISTRY_ABI,
      functionName: "delegationAdapters",
      blockNumber,
    }),
  )) as Hex[];
  const isListed = (adapter: Hex) => listed.some((candidate) => sameAddress(candidate, adapter));
  return configured.safe && isListed(configured.safe) ? { safe: configured.safe } : {};
}

/**
 * Classifies one deployed Safe against an adapter's published admission sets,
 * every read at `at`'s block (see {@link readAtBlock}). Empty code at the
 * account classifies as `false`, unless `at` states the account has code: then
 * it is a node behind the block, which the retry rule asks again.
 */
export async function accountMatchesSafeAdapter(
  publicClient: AdapterPublicClient,
  account: Hex,
  adapter: Hex,
  at: bigint | BlockReadOptions,
): Promise<boolean> {
  const runtime = await readAtBlock(
    at,
    (blockNumber) => publicClient.getCode({ address: account, blockNumber }),
    isEmptyCode,
  );
  if (isEmptyCode(runtime)) return false;
  const runtimeAdmitted = (await readAtBlock(at, (blockNumber) =>
    publicClient.readContract({
      address: adapter,
      abi: ANAFI_SAFE_ADAPTER_ABI,
      functionName: "admittedSafeProxyCodehashes",
      args: [keccak256(runtime)],
      blockNumber,
    }),
  )) as boolean;
  if (!runtimeAdmitted) return false;
  const singleton = (await readAtBlock(at, (blockNumber) =>
    publicClient.readContract({ address: account, abi: SAFE_ABI, functionName: "masterCopy", blockNumber }),
  )) as Hex;
  return (await readAtBlock(at, (blockNumber) =>
    publicClient.readContract({
      address: adapter,
      abi: ANAFI_SAFE_ADAPTER_ABI,
      functionName: "admittedSafeSingletons",
      args: [singleton],
      blockNumber,
    }),
  )) as boolean;
}

/**
 * Resolves the live configured adapter that structurally serves an account,
 * with every read at one block: `options`' block under the retry rule (see
 * {@link readAtBlock}), or the uncached chain tip without it.
 */
export async function readClassifiedAccountAdapter(params: {
  publicClient: AdapterPublicClient;
  registry: Hex;
  configured: DelegationAdapters;
  account: Hex;
  options?: BlockReadOptions;
}): Promise<Hex | null> {
  const at = params.options ?? (await params.publicClient.getBlockNumber({ cacheTime: 0 }));
  const live = await readLiveConfiguredAdapters(params.publicClient, params.registry, params.configured, at);
  if (!live.safe) return null;
  return (await accountMatchesSafeAdapter(params.publicClient, params.account, live.safe, at)) ? live.safe : null;
}
