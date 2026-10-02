import { keccak256 } from "viem";
import { ANAFI_REGISTRY_ABI, ANAFI_SAFE_ADAPTER_ABI, SAFE_ABI } from "./abi";
import type { AccountKind } from "./accounts";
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
  getCode(args: { address: Hex; blockNumber?: bigint }): Promise<Hex | undefined>;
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

/** Intersects the registry's live list with the configured kind table. */
export async function readLiveConfiguredAdapters(
  publicClient: AdapterPublicClient,
  registry: Hex,
  configured: DelegationAdapters,
  blockNumber?: bigint,
): Promise<DelegationAdapters> {
  const listed = (await publicClient.readContract({
    address: registry,
    abi: ANAFI_REGISTRY_ABI,
    functionName: "delegationAdapters",
    blockNumber,
  })) as Hex[];
  const isListed = (adapter: Hex) => listed.some((candidate) => sameAddress(candidate, adapter));
  return configured.safe && isListed(configured.safe) ? { safe: configured.safe } : {};
}

/** Classifies one deployed Safe against an adapter's published admission sets. */
export async function accountMatchesSafeAdapter(
  publicClient: AdapterPublicClient,
  account: Hex,
  adapter: Hex,
  blockNumber: bigint,
): Promise<boolean> {
  const runtime = await publicClient.getCode({ address: account, blockNumber });
  if (runtime === undefined || runtime === "0x") return false;
  const runtimeAdmitted = (await publicClient.readContract({
    address: adapter,
    abi: ANAFI_SAFE_ADAPTER_ABI,
    functionName: "admittedSafeProxyCodehashes",
    args: [keccak256(runtime)],
    blockNumber,
  })) as boolean;
  if (!runtimeAdmitted) return false;
  const singleton = (await publicClient.readContract({ address: account, abi: SAFE_ABI, functionName: "masterCopy", blockNumber })) as Hex;
  return (await publicClient.readContract({
    address: adapter,
    abi: ANAFI_SAFE_ADAPTER_ABI,
    functionName: "admittedSafeSingletons",
    args: [singleton],
    blockNumber,
  })) as boolean;
}

/** Resolves the live configured adapter that structurally serves an account. */
export async function readClassifiedAccountAdapter(params: {
  publicClient: AdapterPublicClient;
  registry: Hex;
  configured: DelegationAdapters;
  account: Hex;
  kind: AccountKind;
}): Promise<Hex | null> {
  if (params.kind !== "safe_module") {
    throw new Error(`unsupported account kind: ${String(params.kind)}`);
  }
  const blockNumber = await params.publicClient.getBlockNumber({ cacheTime: 0 });
  const live = await readLiveConfiguredAdapters(params.publicClient, params.registry, params.configured, blockNumber);
  if (!live.safe) return null;
  return (await accountMatchesSafeAdapter(params.publicClient, params.account, live.safe, blockNumber)) ? live.safe : null;
}
