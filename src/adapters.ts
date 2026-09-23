import { isAddress, keccak256, zeroAddress } from "viem";
import { ANAFI_DF_ADAPTER_ABI, ANAFI_REGISTRY_ABI, ANAFI_SAFE_ADAPTER_ABI, SAFE_ABI } from "./abi";
import type { AccountKind } from "./accounts";
import type { Hex } from "./types";

/** Configured adapter rows for one chain. */
export interface DelegationAdapters {
  safe?: Hex;
  df?: { adapter: Hex; delegationManager: Hex };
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
  getStorageAt(args: { address: Hex; slot: Hex; blockNumber?: bigint }): Promise<Hex | undefined>;
  /**
   * The chain tip. Every snapshot read passes `cacheTime: 0`: viem otherwise
   * answers from a cache of up to its polling interval, and a snapshot pinned
   * to that stale tip misses a write that has just landed — a Safe provisioned
   * a second ago classifies as codeless.
   */
  getBlockNumber(args?: { cacheTime?: number }): Promise<bigint>;
}

/** ERC-1967 implementation slot used only after a proxy runtime is admitted. */
export const ERC1967_IMPLEMENTATION_SLOT: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const EIP7702_DELEGATION = /^0xef0100[0-9a-fA-F]{40}$/;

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
  return {
    ...(configured.safe && isListed(configured.safe) ? { safe: configured.safe } : {}),
    ...(configured.df && isListed(configured.df.adapter) ? { df: configured.df } : {}),
  };
}

/** Reads the address stored in an ERC-1967 address slot. */
function implementationAddress(storage: Hex | undefined): Hex {
  if (storage === undefined || !/^0x[0-9a-fA-F]{64}$/.test(storage)) {
    throw new Error(`admitted ERC-1967 proxy returned an invalid implementation slot: ${String(storage)}`);
  }
  const implementation = `0x${storage.slice(-40)}` as Hex;
  if (!isAddress(implementation, { strict: false }) || sameAddress(implementation, zeroAddress)) {
    throw new Error(`admitted ERC-1967 proxy has no implementation: ${storage}`);
  }
  return implementation;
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

/** Classifies one deployed DeleGator against an adapter's published sets. */
export async function accountMatchesDfAdapter(
  publicClient: AdapterPublicClient,
  account: Hex,
  adapter: Hex,
  blockNumber: bigint,
): Promise<boolean> {
  const runtime = await publicClient.getCode({ address: account, blockNumber });
  if (runtime === undefined || runtime === "0x") return false;
  const runtimeHash = keccak256(runtime);
  if (EIP7702_DELEGATION.test(runtime)) {
    return (await publicClient.readContract({
      address: adapter,
      abi: ANAFI_DF_ADAPTER_ABI,
      functionName: "admittedDeleGatorCodehashes",
      args: [runtimeHash],
      blockNumber,
    })) as boolean;
  }

  const proxyRuntimeAdmitted = (await publicClient.readContract({
    address: adapter,
    abi: ANAFI_DF_ADAPTER_ABI,
    functionName: "admittedDeleGatorProxyCodehashes",
    args: [runtimeHash],
    blockNumber,
  })) as boolean;
  if (!proxyRuntimeAdmitted) return false;

  const implementation = implementationAddress(
    await publicClient.getStorageAt({ address: account, slot: ERC1967_IMPLEMENTATION_SLOT, blockNumber }),
  );
  const implementationRuntime = await publicClient.getCode({ address: implementation, blockNumber });
  if (implementationRuntime === undefined || implementationRuntime === "0x") {
    throw new Error(`admitted ERC-1967 proxy implementation ${implementation} has no code`);
  }
  return (await publicClient.readContract({
    address: adapter,
    abi: ANAFI_DF_ADAPTER_ABI,
    functionName: "admittedDeleGatorCodehashes",
    args: [keccak256(implementationRuntime)],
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
  if (params.kind !== "safe_module" && params.kind !== "df") {
    throw new Error(`unsupported account kind: ${params.kind}`);
  }
  const blockNumber = await params.publicClient.getBlockNumber({ cacheTime: 0 });
  const live = await readLiveConfiguredAdapters(params.publicClient, params.registry, params.configured, blockNumber);
  if (params.kind === "safe_module") {
    if (!live.safe) return null;
    return (await accountMatchesSafeAdapter(params.publicClient, params.account, live.safe, blockNumber)) ? live.safe : null;
  }
  if (!live.df) return null;
  return (await accountMatchesDfAdapter(params.publicClient, params.account, live.df.adapter, blockNumber)) ? live.df.adapter : null;
}
