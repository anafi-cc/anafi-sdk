import { keccak256 } from "viem";
import { ANAFI_REGISTRY_ABI, ANAFI_SAFE_ADAPTER_ABI, SAFE_ABI } from "./abi";
import type { AccountKind } from "./accounts";
import { readAtBlock, type BlockReadOptions } from "./blockRead";
import type { Hex } from "./types";

/** Configured adapter rows for one chain, one row per account kind. */
export interface DelegationAdapters {
  /** The adapter of the `safe_module` kind. */
  safe?: Hex;
  /** The adapter of the `erc20_allow` kind. */
  erc20_allow?: Hex;
}

/** The configured adapter row of `kind`. */
export function delegationAdapterOfKind(adapters: DelegationAdapters, kind: AccountKind): Hex | undefined {
  switch (kind) {
    case "safe_module":
      return adapters.safe;
    case "erc20_allow":
      return adapters.erc20_allow;
  }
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

/** An EIP-7702 delegation pointer: the 0xef0100 prefix, then the 20-byte delegate address, 23 bytes in all. */
const EIP7702_DELEGATION_CODE = /^0xef0100[0-9a-f]{40}$/i;

/** Whether `code` is exactly an EIP-7702 delegation pointer: 23 bytes that start with 0xef0100. */
export function isEip7702DelegationCode(code: Hex | null | undefined): boolean {
  return typeof code === "string" && EIP7702_DELEGATION_CODE.test(code);
}

/**
 * What the ERC20Allow leg makes of one address at one block: no code, an
 * EIP-7702 delegation pointer, other contract code, or no live `erc20_allow`
 * row to serve it.
 */
export type Erc20AllowAccountClass = "no_code" | "eip7702_pointer" | "contract_code" | "leg_not_live";

/** Whether a class is one the ERC20Allow leg serves: no code, or an EIP-7702 pointer. */
export function isServedErc20AllowAccountClass(accountClass: Erc20AllowAccountClass): boolean {
  return accountClass === "no_code" || accountClass === "eip7702_pointer";
}

/**
 * Intersects the registry's live list with the configured kind table, read at
 * `at` (see {@link readAtBlock}); the latest block without it. The result
 * holds each configured row that the registry lists.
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
  const isListed = (adapter: Hex | undefined): adapter is Hex =>
    adapter !== undefined && listed.some((candidate) => sameAddress(candidate, adapter));
  return {
    ...(isListed(configured.safe) ? { safe: configured.safe } : {}),
    ...(isListed(configured.erc20_allow) ? { erc20_allow: configured.erc20_allow } : {}),
  };
}

/**
 * Reads the code at `account` at `at`'s block and classifies it for the
 * ERC20Allow leg. An empty answer is a valid class here, so it passes no
 * empty-answer test to {@link readAtBlock}: it is read once and never asked
 * again as a node behind the block, even where `at` sets `targetHasCode`
 * for the contract reads beside it.
 */
async function readErc20AllowAccountCodeClass(
  publicClient: AdapterPublicClient,
  account: Hex,
  at: bigint | BlockReadOptions,
): Promise<Exclude<Erc20AllowAccountClass, "leg_not_live">> {
  const code = await readAtBlock(at, (blockNumber) => publicClient.getCode({ address: account, blockNumber }));
  if (isEmptyCode(code)) return "no_code";
  return isEip7702DelegationCode(code) ? "eip7702_pointer" : "contract_code";
}

/**
 * Classifies `account` for the ERC20Allow leg, every read at `at`'s block
 * (see {@link readAtBlock}). Answers `"leg_not_live"`, with no read, when no
 * `erc20_allow` row is configured, and after the registry read when the
 * registry does not list the row.
 */
export async function classifyErc20AllowAccount(params: {
  publicClient: AdapterPublicClient;
  registry: Hex;
  configured: DelegationAdapters;
  account: Hex;
  at: bigint | BlockReadOptions;
}): Promise<Erc20AllowAccountClass> {
  if (params.configured.erc20_allow === undefined) return "leg_not_live";
  const live = await readLiveConfiguredAdapters(
    params.publicClient,
    params.registry,
    { erc20_allow: params.configured.erc20_allow },
    params.at,
  );
  if (live.erc20_allow === undefined) return "leg_not_live";
  return readErc20AllowAccountCodeClass(params.publicClient, params.account, params.at);
}

/**
 * Classifies one deployed Safe against an adapter's published admission sets,
 * every read at `at`'s block (see {@link readAtBlock}). Empty code at the
 * account classifies as `false`, unless `at` sets `targetHasCode`: then it is
 * a node behind the block, which the retry rule asks again.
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
 * {@link readAtBlock}), or the uncached chain tip without it. An admitted Safe
 * classifies under the Safe row first. Else an address that the ERC20Allow
 * leg serves classifies under the `erc20_allow` row: a Safe proxy's code is
 * not an EIP-7702 pointer, so a Safe never classifies there.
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
  if (live.safe && (await accountMatchesSafeAdapter(params.publicClient, params.account, live.safe, at)))
    return live.safe;
  if (
    live.erc20_allow &&
    isServedErc20AllowAccountClass(await readErc20AllowAccountCodeClass(params.publicClient, params.account, at))
  ) {
    return live.erc20_allow;
  }
  return null;
}
