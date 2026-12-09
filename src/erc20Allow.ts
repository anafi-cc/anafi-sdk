/**
 * The ERC20Allow leg: the owner calls of a plain address, and the one-block
 * read of its delegation.
 *
 * An ERC20Allow account is a plain address, so each owner act is a plain
 * transaction that the address sends itself: the approval goes to the token,
 * the block switch and the caps go to `AnafiDelegationAdapterERC20Allow`, and
 * the commit goes to the DSL registry. Each calldata builder is byte-identical
 * to its twin in the Rust client.
 *
 * The delegation of one account is its block switch, and the allowance and
 * the cap of each token, all read at one block. {@link erc20AllowNotLiveReason}
 * is the one definition of a live delegation. The adapter's `swapExecutor()`
 * tells whether a document of this kind may swap on the chain
 * ({@link readErc20AllowSwapSupport}).
 *
 * The operation types and the errors of the client methods of this kind
 * (`stageErc20AllowDsl` and the others in `client.ts`) are here too, and so
 * is the call list of the subscription setup, which
 * {@link buildErc20AllowSubscriptionCalls} builds from the chain facts, and
 * the classifier of the calls status of its batch,
 * {@link classifyErc20AllowSubscriptionBatchStatus}.
 */
import { encodeFunctionData, isAddress, isAddressEqual, isHex, maxUint256, zeroAddress } from "viem";
import { ANAFI_ERC20_ALLOW_ADAPTER_ABI, ERC20_APPROVAL_ABI } from "./abi";
import type { AdapterPublicClient } from "./adapters";
import { readAtBlock, type BlockReadOptions } from "./blockRead";
import { documentActionTokens, type DocumentActionTokens } from "./document";
import { buildDslCommitCalldata } from "./dslCommit";
import {
  buildErc20TransferCalldata,
  logsHoldErc20Transfer,
  type Erc20PaymentOutcome,
  type Erc20PaymentTransfer,
  type OwnerRequestStopReason,
  type TransactionLog,
} from "./erc20Payment";
import type { DslStageWarning, Erc20Token, Hex, OnChainDsl, RoutingToken } from "./types";

/** The allowance that the Anafi dapp asks the owner to approve: `approve(adapter, max)`. */
export const ERC20_ALLOW_UNLIMITED_ALLOWANCE: bigint = maxUint256;

/**
 * The least allowance that reads as unlimited: 2^255, about half of
 * {@link ERC20_ALLOW_UNLIMITED_ALLOWANCE}. A token such as Circle's USDC
 * lowers even a max allowance on each pull, so an approval of max stays
 * far above this bound after any number of pulls, and any real token supply
 * stays far below it.
 */
const ERC20_ALLOW_UNLIMITED_ALLOWANCE_FLOOR: bigint = 2n ** 255n;

/** Whether `allowance` reads as unlimited: at least 2^255, so an approval of max still reads unlimited after its pulls. */
export function isUnlimitedErc20Allowance(allowance: bigint): boolean {
  return allowance >= ERC20_ALLOW_UNLIMITED_ALLOWANCE_FLOOR;
}

/** The shortest cap window, in seconds, that the adapter's `setCaps` accepts (`MIN_CAP_PERIOD_SECONDS`). */
export const ERC20_ALLOW_MIN_CAP_PERIOD_SECONDS = 3600;

/** The largest `uint32`, the bound of a cap window in seconds. */
const MAX_UINT32 = 2 ** 32 - 1;

/** One cap that `setCaps` sets: at most `limit` base units of `token` in each window of `periodSeconds`. */
export interface Erc20AllowCapEntry {
  token: Hex;
  limit: bigint;
  periodSeconds: number;
}

/** A plain transaction that the owner's wallet sends from `from`, with no value. */
export interface Erc20AllowOwnerTransaction {
  from: Hex;
  to: Hex;
  data: Hex;
}

/** Builds the ERC-20 `approve(spender, amount)` calldata, sent to the token. */
export function buildErc20ApproveCalldata(spender: Hex, amount: bigint): Hex {
  return encodeFunctionData({ abi: ERC20_APPROVAL_ABI, functionName: "approve", args: [spender, amount] });
}

/** Builds the adapter's `setBlocked(blocked)` calldata, which sets the sender's own switch that refuses each pull. */
export function buildErc20AllowSetBlockedCalldata(blocked: boolean): Hex {
  return encodeFunctionData({ abi: ANAFI_ERC20_ALLOW_ADAPTER_ABI, functionName: "setBlocked", args: [blocked] });
}

/** Builds the adapter's `setCaps(entries)` calldata, which sets the sender's own caps in the order of `entries`. */
export function buildErc20AllowSetCapsCalldata(entries: readonly Erc20AllowCapEntry[]): Hex {
  return encodeFunctionData({
    abi: ANAFI_ERC20_ALLOW_ADAPTER_ABI,
    functionName: "setCaps",
    args: [entries.map((entry) => ({ token: entry.token, limit: entry.limit, periodSeconds: entry.periodSeconds }))],
  });
}

/** Builds the adapter's `clearCaps(tokens)` calldata, which clears the sender's own caps on `tokens`. */
export function buildErc20AllowClearCapsCalldata(tokens: readonly Hex[]): Hex {
  return encodeFunctionData({ abi: ANAFI_ERC20_ALLOW_ADAPTER_ABI, functionName: "clearCaps", args: [tokens] });
}

/**
 * Builds the transaction from `owner` to `dslRegistry` that commits an
 * attested document with `commitDsl`. `commitment`, `validUntil`, `engineSig`
 * and `adapter` are the stage reply's values, relayed unchanged.
 */
export function buildErc20AllowCommitTransaction(params: {
  owner: Hex;
  dslRegistry: Hex;
  commitment: Hex;
  validUntil: bigint;
  engineSig: Hex;
  adapter: Hex;
}): Erc20AllowOwnerTransaction {
  return { from: params.owner, to: params.dslRegistry, data: buildDslCommitCalldata(params) };
}

/** One cap of an account on one token, as `capOf` answers it; `spentInPeriod` is 0 once its stored window ends. */
export interface Erc20AllowCap {
  limit: bigint;
  periodSeconds: number;
  spentInPeriod: bigint;
}

/**
 * The cap on `entry.token` after `setCaps([entry])`, where `current` is the
 * cap there now as `capOf` answers it. The adapter keeps the spent amount
 * when the window length stays the same. It starts with nothing spent when
 * no cap is set or the window length changes.
 */
export function erc20AllowCapAfterSetCaps(current: Erc20AllowCap | null, entry: Erc20AllowCapEntry): Erc20AllowCap {
  const spentInPeriod = current !== null && current.periodSeconds === entry.periodSeconds ? current.spentInPeriod : 0n;
  return { limit: entry.limit, periodSeconds: entry.periodSeconds, spentInPeriod };
}

/**
 * Whether the chain cap `cap` gives at least the room of `entry`: it has the
 * window length of `entry` and a limit at or above the limit of `entry`.
 * `false` when no cap is set.
 */
export function isErc20AllowCapAtLeast(cap: Erc20AllowCap | null, entry: Erc20AllowCapEntry): boolean {
  return cap !== null && cap.periodSeconds === entry.periodSeconds && cap.limit >= entry.limit;
}

/** What one token grants the adapter: the allowance, and the cap, `null` when no cap is set. */
export interface Erc20AllowTokenDelegation {
  token: Hex;
  allowance: bigint;
  cap: Erc20AllowCap | null;
}

/** The delegation of one account at one block: its block switch, and one row per token read, in the order asked. */
export interface Erc20AllowDelegation {
  blocked: boolean;
  tokens: Erc20AllowTokenDelegation[];
  block: bigint;
}

/** Reads a `bool` answer, and refuses an answer of another type. */
function readBoolAnswer(answer: unknown, label: string): boolean {
  if (typeof answer !== "boolean") throw new Error(`${label}: expected a bool`);
  return answer;
}

/** Reads a `uint256` answer, and refuses an answer of another type or a negative one. */
function readUint256Answer(answer: unknown, label: string): bigint {
  if (typeof answer !== "bigint" || answer < 0n) throw new Error(`${label}: expected a uint256`);
  return answer;
}

/** Reads the `capOf` answer `[isSet, limit, periodSeconds, spentInPeriod]`: `null` when `isSet` is false. */
function readCapOfAnswer(answer: unknown, label: string): Erc20AllowCap | null {
  if (!Array.isArray(answer) || answer.length !== 4) throw new Error(`${label}: expected 4 values`);
  const [isSet, limit, periodSeconds, spentInPeriod] = answer as unknown[];
  if (!readBoolAnswer(isSet, `${label}.isSet`)) return null;
  if (
    typeof periodSeconds !== "number" ||
    !Number.isInteger(periodSeconds) ||
    periodSeconds < 0 ||
    periodSeconds > MAX_UINT32
  ) {
    throw new Error(`${label}.periodSeconds: expected a uint32`);
  }
  return {
    limit: readUint256Answer(limit, `${label}.limit`),
    periodSeconds,
    spentInPeriod: readUint256Answer(spentInPeriod, `${label}.spentInPeriod`),
  };
}

/** Reads the token's `allowance(account, adapter)` at `at`'s block, under the rule of {@link readAtBlock}. */
async function readAllowanceAtBlock(
  publicClient: AdapterPublicClient,
  token: Hex,
  account: Hex,
  adapter: Hex,
  at: bigint | BlockReadOptions,
): Promise<bigint> {
  const allowance = await readAtBlock(at, (blockNumber) =>
    publicClient.readContract({
      address: token,
      abi: ERC20_APPROVAL_ABI,
      functionName: "allowance",
      args: [account, adapter],
      blockNumber,
    }),
  );
  return readUint256Answer(allowance, `allowance(${account}, ${adapter}) of ${token}`);
}

/**
 * Reads the delegation of `account` to `adapter`: `isBlocked(account)`, and
 * for each of `tokens` the token's `allowance(account, adapter)` and the
 * adapter's `capOf(account, token)`. Each read is at `at`'s block, under the
 * rule of {@link readAtBlock}. An answer of the wrong type fails the read.
 */
export async function readErc20AllowDelegation(params: {
  publicClient: AdapterPublicClient;
  adapter: Hex;
  account: Hex;
  tokens: readonly Hex[];
  at: bigint | BlockReadOptions;
}): Promise<Erc20AllowDelegation> {
  const { publicClient, adapter, account, at } = params;
  const readBlocked = readAtBlock(at, (blockNumber) =>
    publicClient.readContract({
      address: adapter,
      abi: ANAFI_ERC20_ALLOW_ADAPTER_ABI,
      functionName: "isBlocked",
      args: [account],
      blockNumber,
    }),
  );
  const readTokens = params.tokens.map(async (token): Promise<Erc20AllowTokenDelegation> => {
    const [allowance, cap] = await Promise.all([
      readAllowanceAtBlock(publicClient, token, account, adapter, at),
      readAtBlock(at, (blockNumber) =>
        publicClient.readContract({
          address: adapter,
          abi: ANAFI_ERC20_ALLOW_ADAPTER_ABI,
          functionName: "capOf",
          args: [account, token],
          blockNumber,
        }),
      ),
    ]);
    return { token, allowance, cap: readCapOfAnswer(cap, `capOf(${account}, ${token})`) };
  });
  const [blocked, tokens] = await Promise.all([readBlocked, Promise.all(readTokens)]);
  return {
    blocked: readBoolAnswer(blocked, `isBlocked(${account})`),
    tokens,
    block: typeof at === "bigint" ? at : at.block,
  };
}

/**
 * Reads the allowance of `account` to `adapter` on each of `tokens`, in the
 * order asked, each at `at`'s block under the rule of {@link readAtBlock}.
 * An answer of the wrong type fails the read.
 */
export async function readErc20AllowAllowances(params: {
  publicClient: AdapterPublicClient;
  adapter: Hex;
  account: Hex;
  tokens: readonly Hex[];
  at: bigint | BlockReadOptions;
}): Promise<bigint[]> {
  return Promise.all(
    params.tokens.map((token) =>
      readAllowanceAtBlock(params.publicClient, token, params.account, params.adapter, params.at),
    ),
  );
}

/**
 * What the adapter answers about swaps: `served` for a non-zero
 * `swapExecutor()`, `not_served` for the zero address or a reverted call.
 * `served` says nothing about the router list: the adapter has no view of its
 * whole list, and the pair of a swap is known only after the aggregator's
 * quote. So an adapter that permits no router pair still answers `served`,
 * and a swap rule committed then cannot run until a pair is permitted.
 */
export type Erc20AllowSwapSupport = "served" | "not_served";

/** How deep {@link isRevertedCall} follows an error's `cause` chain. */
const MAX_CAUSE_DEPTH = 16;

/**
 * Whether `error` is a call revert: viem's contract revert, its class of a
 * node's revert answer, or a JSON-RPC error answer with code 3. It reads the
 * names of viem's error classes, as `blockRead.ts` does, so an error from
 * another copy of viem reads the same.
 */
function isRevertedCall(error: unknown): boolean {
  let link: unknown = error;
  for (let depth = 0; typeof link === "object" && link !== null && depth < MAX_CAUSE_DEPTH; depth += 1) {
    if ("name" in link && (link.name === "ContractFunctionRevertedError" || link.name === "ExecutionRevertedError"))
      return true;
    if ("code" in link && link.code === 3) return true;
    link = "cause" in link ? link.cause : undefined;
  }
  return false;
}

/**
 * Reads whether `adapter` runs swaps, from its `swapExecutor()` at the latest
 * block: `served` for a non-zero address, and `not_served` for the zero
 * address or a reverted call, which an adapter with no such function gives.
 * Each other failed read, and an answer that is not an address, throws
 * {@link Erc20AllowSwapSupportUnreadError}, so a failure never reads as an
 * answer.
 */
export async function readErc20AllowSwapSupport(params: {
  publicClient: AdapterPublicClient;
  adapter: Hex;
}): Promise<Erc20AllowSwapSupport> {
  let executor: unknown;
  try {
    executor = await params.publicClient.readContract({
      address: params.adapter,
      abi: ANAFI_ERC20_ALLOW_ADAPTER_ABI,
      functionName: "swapExecutor",
    });
  } catch (error) {
    if (isRevertedCall(error)) return "not_served";
    throw new Erc20AllowSwapSupportUnreadError(params.adapter, error);
  }
  if (typeof executor !== "string" || !isAddress(executor, { strict: false }))
    throw new Erc20AllowSwapSupportUnreadError(params.adapter, new Error("swapExecutor() answered no address"));
  return isAddressEqual(executor, zeroAddress) ? "not_served" : "served";
}

/** Why a delegation is not live for a set of tokens: the block switch, or the first token with no allowance or no cap room. */
export type Erc20AllowNotLiveReason =
  | { kind: "blocked" }
  | { kind: "allowance_zero"; token: Hex }
  | { kind: "cap_exhausted"; token: Hex };

/**
 * Answers why `delegation` is not live for `tokens`, or `null` when it is.
 * The block switch comes first. Then, for each token in order, an allowance of
 * 0 answers `allowance_zero`, and a set cap with `spentInPeriod >= limit`
 * answers `cap_exhausted`. A token with no row in `delegation` has allowance
 * 0, and a cap of limit 0 has no room. Addresses compare without regard to case.
 */
export function erc20AllowNotLiveReason(
  delegation: Erc20AllowDelegation,
  tokens: readonly Hex[],
): Erc20AllowNotLiveReason | null {
  if (delegation.blocked) return { kind: "blocked" };
  for (const token of tokens) {
    const row = delegation.tokens.find((candidate) => candidate.token.toLowerCase() === token.toLowerCase());
    if (row === undefined || row.allowance === 0n) return { kind: "allowance_zero", token };
    if (row.cap !== null && row.cap.spentInPeriod >= row.cap.limit) return { kind: "cap_exhausted", token };
  }
  return null;
}

/**
 * The symbols of tokens(D), the tokens that the engine pulls for a document
 * of this kind whose actions spend `tokens.spentTokens`
 * (`documentActionTokens`): each send token and each exchange input token in
 * document order, then the fee token when no action spends it.
 */
export function erc20AllowDocumentTokenSymbols(tokens: {
  feeToken: RoutingToken | null;
  spentTokens: readonly RoutingToken[];
}): RoutingToken[] {
  return tokens.feeToken === null || tokens.spentTokens.includes(tokens.feeToken)
    ? [...tokens.spentTokens]
    : [...tokens.spentTokens, tokens.feeToken];
}

/** The token facts of a chain that a document of this kind is weighed against. */
export interface Erc20AllowChainTokens {
  /** The chain's native coin, which this kind cannot send, sell or buy. */
  native: RoutingToken;
  /** The chain's ERC-20 table. */
  erc20s: readonly Erc20Token[];
}

/** The chain facts that {@link findErc20AllowDocumentRefusal} weighs a document against. */
export interface Erc20AllowChainFacts extends Erc20AllowChainTokens {
  /** Whether the chain's adapter runs swaps ({@link readErc20AllowSwapSupport}), or `null` while it is not read. */
  swapSupport: Erc20AllowSwapSupport | null;
}

/** Why the tokens or the swaps of a document stop it on the ERC20Allow leg: one member for each cause. */
export type Erc20AllowDocumentRefusal =
  /** A text that `normalizeDocument` refuses. */
  | { kind: "unreadable" }
  /** A send value of rule `rule` names no token. */
  | { kind: "unnamed_send_token"; rule: string }
  /** A swap input of rule `rule` names no token. */
  | { kind: "unnamed_sold_token"; rule: string }
  /** A swap of rule `rule` sells `token`, the native coin. */
  | { kind: "native_sold_token"; rule: string; token: RoutingToken }
  /** A swap of rule `rule` buys `token`, the native coin. */
  | { kind: "native_bought_token"; rule: string; token: RoutingToken }
  /**
   * A swap of rule `rule` buys a token with no row in the chain's ERC-20
   * table: `token` is that symbol, or `null` when the symbol is not a
   * {@link RoutingToken}, so it is never confused with the native coin.
   */
  | { kind: "bought_token_not_configured"; rule: string; token: RoutingToken | null }
  /** A send spends `token`, the native coin. */
  | { kind: "native_send_token"; token: RoutingToken }
  /** Rule `rule` swaps, and the chain's adapter runs no swap. */
  | { kind: "swaps_not_served"; rule: string }
  /** Rule `rule` swaps, and whether the chain's adapter runs swaps is not read. */
  | { kind: "swap_support_unread"; rule: string };

/** The token refusals, causes 1 to 6, of {@link findErc20AllowDocumentRefusal}. */
type Erc20AllowTokenRefusal = Exclude<Erc20AllowDocumentRefusal, { kind: "swaps_not_served" | "swap_support_unread" }>;

/**
 * Finds the first token refusal of {@link findErc20AllowDocumentRefusal}
 * that holds for the actions that `documentActionTokens` read; `null` when
 * none holds.
 */
function findErc20AllowTokenRefusal(
  actionTokens: DocumentActionTokens,
  chainTokens: Erc20AllowChainTokens,
): Erc20AllowTokenRefusal | null {
  if (actionTokens.kind === "unreadable") return { kind: "unreadable" };
  if (actionTokens.kind === "unnamed")
    return {
      kind: actionTokens.actionKind === "send" ? "unnamed_send_token" : "unnamed_sold_token",
      rule: actionTokens.rule,
    };
  const { native, erc20s } = chainTokens;
  const nativeSold = actionTokens.swaps.find((swap) => swap.sold === native);
  if (nativeSold !== undefined) return { kind: "native_sold_token", rule: nativeSold.rule, token: native };
  const nativeBought = actionTokens.swaps.find((swap) => swap.bought === native);
  if (nativeBought !== undefined) return { kind: "native_bought_token", rule: nativeBought.rule, token: native };
  const boughtNotConfigured = actionTokens.swaps.find((swap) => !erc20s.some((erc20) => erc20.symbol === swap.bought));
  if (boughtNotConfigured !== undefined)
    return { kind: "bought_token_not_configured", rule: boughtNotConfigured.rule, token: boughtNotConfigured.bought };
  if (actionTokens.spentTokens.includes(native)) return { kind: "native_send_token", token: native };
  return null;
}

/**
 * Finds why the tokens or the swaps of `yaml` stop it on the ERC20Allow leg
 * of a chain with `chain`'s facts, or `null`. It throws nothing. The causes
 * are weighed in this order, and the first that holds answers:
 *
 * 1. `unreadable`: a text that `documentActionTokens` cannot read.
 * 2. `unnamed_send_token` or `unnamed_sold_token`: the first send value or
 *    swap input, in document order, that names no token.
 * 3. `native_sold_token`: the first swap, in document order, that sells the
 *    native coin.
 * 4. `native_bought_token`: the first swap that buys the native coin.
 * 5. `bought_token_not_configured`: the first swap whose bought token has no
 *    row in `chain.erc20s`.
 * 6. `native_send_token`: a send of the native coin. No swap sells it by now,
 *    so a native coin among the spent tokens is a send's.
 * 7. `swaps_not_served` or `swap_support_unread`: the first swap, while
 *    `chain.swapSupport` is `not_served` or `null`. A document with no swap
 *    does not weigh `swapSupport`.
 *
 * The sold side comes before the bought side, because the sold token is the
 * one that the wallet approves. A purchase alone needs no approval of the
 * bought token; the token needs one when it is also a spent token or the fee
 * token.
 */
export function findErc20AllowDocumentRefusal(
  yaml: string,
  chain: Erc20AllowChainFacts,
): Erc20AllowDocumentRefusal | null {
  return findErc20AllowDocumentRefusalFromActions(documentActionTokens(yaml), chain);
}

/**
 * The decision of {@link findErc20AllowDocumentRefusal} for the actions that
 * `documentActionTokens` already read from the document, so a caller that
 * holds them reads the text one time.
 */
export function findErc20AllowDocumentRefusalFromActions(
  actionTokens: DocumentActionTokens,
  chain: Erc20AllowChainFacts,
): Erc20AllowDocumentRefusal | null {
  const tokenCause = findErc20AllowTokenRefusal(actionTokens, chain);
  if (tokenCause !== null || actionTokens.kind !== "named") return tokenCause;
  const [firstSwap] = actionTokens.swaps;
  if (firstSwap === undefined || chain.swapSupport === "served") return null;
  return {
    kind: chain.swapSupport === "not_served" ? "swaps_not_served" : "swap_support_unread",
    rule: firstSwap.rule,
  };
}

/** The error that {@link readErc20AllowDocumentTokens} throws for `refusal`. */
function erc20AllowTokenRefusalError(refusal: Erc20AllowTokenRefusal): Error {
  switch (refusal.kind) {
    case "unreadable":
      return new Erc20AllowSpentTokenUnnamedError(null);
    case "unnamed_send_token":
    case "unnamed_sold_token":
      return new Erc20AllowSpentTokenUnnamedError(refusal.rule);
    case "native_sold_token":
      return new Erc20AllowNativeSwapTokenError(refusal.rule, "sold", refusal.token);
    case "native_bought_token":
      return new Erc20AllowNativeSwapTokenError(refusal.rule, "bought", refusal.token);
    case "bought_token_not_configured":
      return new Error(
        refusal.token === null
          ? `rule ${refusal.rule} buys a token that the SDK does not know`
          : `rule ${refusal.rule} buys ${refusal.token}, which has no ERC-20 contract on this chain`,
      );
    case "native_send_token":
      return new Error(`${refusal.token} has no ERC-20 contract on this chain`);
  }
}

/**
 * Reads tokens(D) of `yaml` ({@link erc20AllowDocumentTokenSymbols}), each
 * token with its contract from `erc20s`, the chain's ERC-20 table. It throws
 * the error of each token cause, 1 to 6, of
 * {@link findErc20AllowDocumentRefusal}:
 * {@link Erc20AllowSpentTokenUnnamedError} for an unreadable document or an
 * unnamed send or swap input, {@link Erc20AllowNativeSwapTokenError} for a
 * swap that sells or buys `native`, and an `Error` for a bought token with no
 * row in `erc20s` or a native send. Then it refuses a document with no fee
 * token and a spent token with no contract on this chain. It does not weigh
 * whether the adapter runs swaps, because tokens(D) does not depend on it.
 */
export function readErc20AllowDocumentTokens(
  yaml: string,
  native: RoutingToken,
  erc20s: readonly Erc20Token[],
): Erc20Token[] {
  return readErc20AllowDocumentTokensFromActions(documentActionTokens(yaml), native, erc20s);
}

/**
 * The reader of {@link readErc20AllowDocumentTokens} for the actions that
 * `documentActionTokens` already read from the document, so a caller that
 * holds them reads the text one time. It throws the same errors.
 */
export function readErc20AllowDocumentTokensFromActions(
  actionTokens: DocumentActionTokens,
  native: RoutingToken,
  erc20s: readonly Erc20Token[],
): Erc20Token[] {
  const refusal = findErc20AllowTokenRefusal(actionTokens, { native, erc20s });
  if (refusal !== null) throw erc20AllowTokenRefusalError(refusal);
  // The token causes above refuse every document that the reader did not name.
  if (actionTokens.kind !== "named") throw new Erc20AllowSpentTokenUnnamedError(null);
  if (actionTokens.feeToken === null) throw new Error("an ERC20Allow document needs global.fees_method");
  return erc20AllowDocumentTokenSymbols(actionTokens).map((symbol) => {
    const row = erc20s.find((candidate) => candidate.symbol === symbol);
    if (row === undefined) throw new Error(`${symbol} has no ERC-20 contract on this chain`);
    return { symbol, address: row.address };
  });
}

/** What `AnafiClient.stageErc20AllowDsl` stages: a document of `account`, the plain address that will commit it. */
export interface StageErc20AllowDslParams {
  account: Hex;
  adapter: Hex;
  yaml: string;
  /** The 32-byte salt included in the document commitment. */
  salt: Hex;
  /** The registry identity this document was built on, or `null` when no document was committed. */
  parent: OnChainDsl | null;
  /**
   * A cap that the owner will set with `setCaps` before the commit. The
   * cap check of the stage reads the cap of its token as that `setCaps`
   * leaves it ({@link erc20AllowCapAfterSetCaps}), in place of the cap on chain.
   */
  plannedCap?: Erc20AllowCapEntry;
}

/**
 * A document of the ERC20Allow leg that the engine has staged, with what its
 * commit needs. The owner has signed nothing. It commits only through
 * `AnafiClient.commitStagedErc20AllowDsl`.
 */
export interface StagedErc20AllowDsl {
  account: Hex;
  adapter: Hex;
  yaml: string;
  salt: Hex;
  /** `keccak256(salt ‖ yaml)`, as the engine echoed it and this client re-derived it. */
  commitment: Hex;
  /** The engine's recoverable signature over the adapter-bound commit attestation. */
  engineSig: Hex;
  /** The deadline of the engine's attestation, in Unix seconds. */
  attestationValidUntilUnixSeconds: number;
  /** The engine's sanity findings, in its order, each with its check. */
  warnings: DslStageWarning[];
  /** tokens(D): each send token, each exchange input token and the fee token, in document order, the fee token last when it is new. */
  tokens: Erc20Token[];
  /** The tokens of `tokens` whose allowance was 0 at the stage read. */
  approvals: Erc20Token[];
}

/** One wallet prompt of an ERC20Allow commit: the approval of one token, or the commit itself. */
export type Erc20AllowCommitStep = { kind: "approve"; token: Hex } | { kind: "commit" };

/** The outcome of one or more plain owner transactions; `confirmedBlock` is the last receipt's block, `null` when none was sent. */
export interface Erc20AllowOwnerTransactionsResult {
  txHashes: Hex[];
  confirmedBlock: bigint | null;
}

/**
 * One step of the subscription setup. The setup runs them in this order: the
 * first payment, the reset of a finite nonzero allowance to zero, the
 * approval, the cap and the commit.
 */
export type Erc20AllowSubscriptionStep = "payment" | "allowance_reset" | "approve" | "cap" | "commit";

/** One plain transaction of the subscription setup, which the payer sends: the step that it does, its target and its calldata. */
export interface Erc20AllowSubscriptionCall {
  step: Erc20AllowSubscriptionStep;
  to: Hex;
  data: Hex;
}

/**
 * A monthly payment that `AnafiClient.setUpErc20AllowSubscription` puts on
 * chain for the payer `staged.account`: the first payment of `amount` base
 * units of `token` to `payee`, the unlimited approval of `token` to
 * `staged.adapter`, with a reset to zero before it when the allowance is
 * finite and not zero, the cap `cap`, and the commit of `staged`.
 */
export interface Erc20AllowSubscriptionPlan {
  token: Hex;
  payee: Hex;
  amount: bigint;
  /** The cap that the setup sets with `setCaps`; its token is `token`. */
  cap: Erc20AllowCapEntry;
  staged: StagedErc20AllowDsl;
  /**
   * The other commitments that the caller staged for this monthly payment.
   * A chain commitment equal to one of them, or to `staged.commitment`, is
   * the document of this payment ({@link isExpectedErc20AllowSubscriptionCommitment}).
   */
  expectedCommitments: readonly Hex[];
}

/** The facts of the payer at one block that decide the call list: the allowance and the cap of the plan's token, and the committed document. */
export interface Erc20AllowSubscriptionChainFacts {
  allowance: bigint;
  cap: Erc20AllowCap | null;
  commitment: OnChainDsl | null;
}

/** Whether `commitment` is the document of `plan`: `plan.staged.commitment` or one of `plan.expectedCommitments`, compared without regard to case. */
export function isExpectedErc20AllowSubscriptionCommitment(plan: Erc20AllowSubscriptionPlan, commitment: Hex): boolean {
  return [plan.staged.commitment, ...plan.expectedCommitments].some(
    (expected) => expected.toLowerCase() === commitment.toLowerCase(),
  );
}

/**
 * Builds the calls that the subscription setup of `plan` still needs, in
 * step order, from the facts of one block and from `paymentConfirmed`:
 *
 * - the `transfer` of the payment to the token, unless `paymentConfirmed`;
 * - `approve(adapter, 0)` to the token, when the allowance is finite and not
 *   zero, because some tokens, such as USDT, refuse a change from one
 *   nonzero allowance to another;
 * - `approve(adapter, max)` to the token, unless the allowance is unlimited
 *   ({@link isUnlimitedErc20Allowance});
 * - `setCaps([plan.cap])` to the adapter, unless the cap gives at least the
 *   room of `plan.cap` ({@link isErc20AllowCapAtLeast});
 * - the commit of `plan.staged` to `dslRegistry`, unless the chain
 *   commitment is one that the plan expects
 *   ({@link isExpectedErc20AllowSubscriptionCommitment}). Any other chain
 *   commitment keeps the commit in the list.
 */
export function buildErc20AllowSubscriptionCalls(params: {
  plan: Erc20AllowSubscriptionPlan;
  dslRegistry: Hex;
  paymentConfirmed: boolean;
  chain: Erc20AllowSubscriptionChainFacts;
}): Erc20AllowSubscriptionCall[] {
  const { plan, chain } = params;
  const { staged } = plan;
  const calls: Erc20AllowSubscriptionCall[] = [];
  if (!params.paymentConfirmed)
    calls.push({ step: "payment", to: plan.token, data: buildErc20TransferCalldata(plan.payee, plan.amount) });
  if (!isUnlimitedErc20Allowance(chain.allowance)) {
    if (chain.allowance !== 0n)
      calls.push({ step: "allowance_reset", to: plan.token, data: buildErc20ApproveCalldata(staged.adapter, 0n) });
    calls.push({
      step: "approve",
      to: plan.token,
      data: buildErc20ApproveCalldata(staged.adapter, ERC20_ALLOW_UNLIMITED_ALLOWANCE),
    });
  }
  if (!isErc20AllowCapAtLeast(chain.cap, plan.cap))
    calls.push({ step: "cap", to: staged.adapter, data: buildErc20AllowSetCapsCalldata([plan.cap]) });
  if (chain.commitment === null || !isExpectedErc20AllowSubscriptionCommitment(plan, chain.commitment.hash)) {
    const commit = buildErc20AllowCommitTransaction({
      owner: staged.account,
      dslRegistry: params.dslRegistry,
      commitment: staged.commitment,
      validUntil: BigInt(staged.attestationValidUntilUnixSeconds),
      engineSig: staged.engineSig,
      adapter: staged.adapter,
    });
    calls.push({ step: "commit", to: commit.to, data: commit.data });
  }
  return calls;
}

/** A step of the subscription setup that the chain confirmed: the step, the hash of its transaction and the block of its receipt. */
export interface Erc20AllowSubscriptionConfirmedStep {
  step: Erc20AllowSubscriptionStep;
  /** For the payment, the hash of the mined transaction that holds the `Transfer` event; for each other step, the hash that the wallet returned. */
  txHash: Hex;
  blockNumber: bigint;
}

/** What `AnafiClient.setUpErc20AllowSubscription` sets up, for which payer, and what it reports while it runs. */
export interface SetUpErc20AllowSubscriptionParams {
  /** The account that the wallet must have connected. It must be `plan.staged.account`. */
  payer: Hex;
  plan: Erc20AllowSubscriptionPlan;
  /** Whether the `Transfer` event of the first payment of `plan` is already confirmed. When it is, the setup sends no payment. */
  paymentConfirmed: boolean;
  /**
   * The lowest block in which a receipt can prove the payment of the setup:
   * the block after the chain tip that the caller read before the payment
   * request. A receipt of the payment in a lower block ends the setup with
   * `payment_receipt_below_lowest_block`.
   */
  lowestPaymentBlock: bigint;
  /** Stops the setup before its next wallet request once it is aborted. It does not stop a submitted transaction. */
  signal?: AbortSignal;
  /**
   * Runs just before the wallet is asked for `step`, and the request waits
   * for the promise that it returns. An abort of `signal` from inside it
   * still stops the request. A thrown callback or a rejected promise does not
   * stop the setup.
   */
  onRequested?: (step: Erc20AllowSubscriptionStep) => void | Promise<void>;
  /**
   * Runs with the hash that the wallet returned for `step`, before the
   * receipt wait. It never runs for an answer that is not a 32-byte hex
   * hash. A thrown callback does not stop the setup.
   */
  onSubmitted?: (step: Erc20AllowSubscriptionStep, txHash: Hex) => void;
  /**
   * Runs for each step that this setup sent, once the chain confirms it: the
   * payment when its receipt holds its `Transfer` event, and each other step
   * when a read at or above the block of its receipt shows its state. A
   * thrown callback does not stop the setup.
   */
  onStepConfirmed?: (confirmed: Erc20AllowSubscriptionConfirmedStep) => void;
}

/**
 * What became of a subscription setup. The steps that landed before the end
 * stay on chain in each case.
 *
 * - `completed`: a read at `block` shows each step complete.
 * - `stopped_before_request`: the wallet was not asked for `step`.
 * - `payment_not_made`: the payment transaction `txHash` was mined with no
 *   `Transfer` event of the payment, for `reason` as {@link Erc20PaymentOutcome}
 *   names it. The setup asked for no later step.
 * - `payment_receipt_below_lowest_block`: the receipt of the payment
 *   transaction `txHash` is in a block below the lowest payment block, so it
 *   proves nothing about this payment. The setup asked for no later step.
 *   This never means that the payment was not made.
 * - `step_reverted`: the transaction `txHash` of `step` reverted. The setup
 *   asked for no later step.
 * - `step_without_effect`: the transaction `txHash` of `step` succeeded in
 *   this setup, and a later read does not show the state of `step`. The
 *   setup does not ask for that step again.
 * - `attestation_lapsed`: the attestation of the staged document lapsed
 *   before the commit request. Stage the document again, and run the setup
 *   with the new staged document.
 * - `unexpected_commitment`: the chain holds `commitment`, which the plan
 *   does not expect. The setup asked for no later step.
 */
export type Erc20AllowSubscriptionOutcome =
  | { kind: "completed"; block: bigint }
  | { kind: "stopped_before_request"; step: Erc20AllowSubscriptionStep; reason: OwnerRequestStopReason }
  | {
      kind: "payment_not_made";
      reason: Exclude<Erc20PaymentOutcome["kind"], "paid" | "receipt_below_lowest_block" | "stopped_before_request">;
      txHash: Hex;
    }
  | { kind: "payment_receipt_below_lowest_block"; txHash: Hex }
  | { kind: "step_reverted"; step: Exclude<Erc20AllowSubscriptionStep, "payment">; txHash: Hex }
  | { kind: "step_without_effect"; step: Exclude<Erc20AllowSubscriptionStep, "payment">; txHash: Hex }
  | { kind: "attestation_lapsed" }
  | { kind: "unexpected_commitment"; commitment: OnChainDsl };

/** One receipt of a batch, as the calls status names it. */
interface Erc20AllowSubscriptionBatchReceipt {
  status: "success" | "reverted";
  logs: TransactionLog[];
  blockNumber: bigint;
  transactionHash: Hex;
}

/** The fields of a calls status that decide its class: the EIP-5792 status code, the atomic flag and the receipts. */
interface Erc20AllowSubscriptionBatchStatus {
  statusCode: number;
  atomic: boolean;
  receipts: Erc20AllowSubscriptionBatchReceipt[];
}

/** Whether `value` is a non-null object, so that its fields can be read. */
function isFieldRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Reads one log of a batch receipt, or `null` when a field is missing or malformed. */
function readBatchReceiptLog(value: unknown): TransactionLog | null {
  if (!isFieldRecord(value)) return null;
  const { address, topics, data } = value;
  if (typeof address !== "string" || !isAddress(address, { strict: false })) return null;
  if (!Array.isArray(topics) || !topics.every((topic) => typeof topic === "string" && isHex(topic))) return null;
  if (typeof data !== "string" || !isHex(data)) return null;
  return { address: address as Hex, topics: topics as Hex[], data };
}

/** Reads one receipt of a calls status in viem's form, or `null` when a field is missing or malformed. */
function readBatchReceipt(value: unknown): Erc20AllowSubscriptionBatchReceipt | null {
  if (!isFieldRecord(value)) return null;
  const { status, logs, blockNumber, transactionHash } = value;
  if (status !== "success" && status !== "reverted") return null;
  if (typeof blockNumber !== "bigint" || blockNumber < 0n) return null;
  if (typeof transactionHash !== "string" || !isHex(transactionHash) || transactionHash.length !== 66) return null;
  if (!Array.isArray(logs)) return null;
  const readLogs = logs.map(readBatchReceiptLog);
  if (readLogs.some((log) => log === null)) return null;
  return { status, logs: readLogs as TransactionLog[], blockNumber, transactionHash };
}

/** Reads a calls status in the form of viem's `getCallsStatus`, or `null` when a field that decides its class is missing or malformed. */
function readBatchStatus(value: unknown): Erc20AllowSubscriptionBatchStatus | null {
  if (!isFieldRecord(value)) return null;
  const { statusCode, atomic, receipts } = value;
  if (typeof statusCode !== "number" || !Number.isInteger(statusCode)) return null;
  if (typeof atomic !== "boolean" || !Array.isArray(receipts)) return null;
  const readReceipts = receipts.map(readBatchReceipt);
  if (readReceipts.some((receipt) => receipt === null)) return null;
  return { statusCode, atomic, receipts: readReceipts as Erc20AllowSubscriptionBatchReceipt[] };
}

/**
 * The class of the calls status of a subscription batch:
 * - `pending`: the batch is not final yet;
 * - `payment_proven`: in the status of the wallet, the receipt `txHash` at
 *   `blockNumber` holds the `Transfer` event of the payment;
 *   `lastReceiptBlock` is the highest block of a receipt of the batch. This
 *   is the word of the wallet, not a proof of the payment;
 * - `final_without_payment`: a batch that holds no payment is final;
 *   `lastReceiptBlock` is `null` when the status names no receipt;
 * - `nothing_landed`: an atomic batch failed completely (status 400 or 500), with no proof;
 * - `unknown`: each other status, an unreadable one included;
 * - `unknown_to_wallet`: the wallet answered that it does not know the
 *   batch identifier (EIP-5792 code 5730). Only a status read gives it,
 *   never {@link classifyErc20AllowSubscriptionBatchStatus}.
 */
export type Erc20AllowSubscriptionBatchStatusClass =
  | { kind: "pending" }
  | { kind: "payment_proven"; txHash: Hex; blockNumber: bigint; lastReceiptBlock: bigint }
  | { kind: "final_without_payment"; lastReceiptBlock: bigint | null }
  | { kind: "nothing_landed" }
  | { kind: "unknown" }
  | { kind: "unknown_to_wallet" };

/**
 * Classifies `callsStatus`, a calls status in the form of viem's
 * `getCallsStatus`, of a batch that holds the payment `transfer`, or no
 * payment when `transfer` is `null`. The first rule that fits decides:
 *
 * 1. A status code from 100 to 199 is `pending`.
 * 2. A successful receipt that holds the `Transfer` event of `transfer`
 *    ({@link logsHoldErc20Transfer}) is `payment_proven`, whatever the status
 *    code and the atomic flag say.
 * 3. The status code 400 or 500 of an atomic batch is `nothing_landed`: a
 *    complete failure. Each other failure code gives no such guarantee.
 * 4. Each other status is `unknown`.
 *
 * For a batch with no payment, a final status code (200 to 299, or 400 to
 * 699) is `final_without_payment` in place of rules 2 to 4. A status with a
 * field that decides its class missing or malformed is `unknown`.
 */
export function classifyErc20AllowSubscriptionBatchStatus(
  callsStatus: unknown,
  transfer: Erc20PaymentTransfer | null,
): Erc20AllowSubscriptionBatchStatusClass {
  const status = readBatchStatus(callsStatus);
  if (status === null) return { kind: "unknown" };
  const { statusCode, atomic, receipts } = status;
  if (statusCode >= 100 && statusCode < 200) return { kind: "pending" };
  const lastReceiptBlock = receipts.reduce<bigint | null>(
    (highest, receipt) => (highest === null || receipt.blockNumber > highest ? receipt.blockNumber : highest),
    null,
  );
  if (transfer === null) {
    const final = (statusCode >= 200 && statusCode < 300) || (statusCode >= 400 && statusCode < 700);
    return final ? { kind: "final_without_payment", lastReceiptBlock } : { kind: "unknown" };
  }
  const proof = receipts.find(
    (receipt) => receipt.status === "success" && logsHoldErc20Transfer(receipt.logs, transfer),
  );
  if (proof !== undefined && lastReceiptBlock !== null) {
    return {
      kind: "payment_proven",
      txHash: proof.transactionHash,
      blockNumber: proof.blockNumber,
      lastReceiptBlock,
    };
  }
  if (atomic && (statusCode === 400 || statusCode === 500)) return { kind: "nothing_landed" };
  return { kind: "unknown" };
}

/**
 * The time, in seconds, that the subscription setup keeps free before the
 * deadline of the staged attestation, for the wallet prompt and the
 * inclusion of the commit: at its last check before a request that holds the
 * commit, it counts the attestation as lapsed when no more than this
 * remains.
 */
export const ERC20_ALLOW_SUBSCRIPTION_ATTESTATION_MARGIN_SECONDS = 300;

/** What `AnafiClient.setUpErc20AllowSubscriptionInBatch` sets up, for which payer, and what it reports while it runs. */
export interface SetUpErc20AllowSubscriptionInBatchParams {
  /** The account that the wallet must have connected. It must be `plan.staged.account`. */
  payer: Hex;
  plan: Erc20AllowSubscriptionPlan;
  /** Whether the `Transfer` event of the first payment of `plan` is already confirmed. When it is, the batch holds no payment. */
  paymentConfirmed: boolean;
  /**
   * The lowest block in which a receipt can prove the payment of the batch:
   * the block after the chain tip that the caller read before the request. A
   * receipt of the payment in a lower block is an older transfer, and the
   * result is then `unknown`. A batch with no payment does not use it.
   */
  lowestPaymentBlock: bigint;
  /** Stops the setup before the batch request once it is aborted. It does not stop an accepted batch. */
  signal?: AbortSignal;
  /**
   * Runs with the identifier of the batch just before the wallet is asked
   * for it, so that the caller can store it first, and the request waits for
   * the promise that it returns. An abort of `signal` from inside it still
   * stops the request. A thrown callback or a rejected promise does not stop
   * the setup.
   */
  onRequested?: (batchId: string) => void | Promise<void>;
  /** Runs with the identifier that the wallet answered once it accepted the batch, before the status wait. A thrown callback does not stop the setup. */
  onSubmitted?: (batchId: string) => void;
}

/** What `AnafiClient.readErc20AllowSubscriptionBatchResult` reads: the batch `batchId` of the subscription of `plan` for `payer`. */
export interface ReadErc20AllowSubscriptionBatchResultParams {
  payer: Hex;
  plan: Erc20AllowSubscriptionPlan;
  batchId: string;
  /** Whether the batch holds the first payment of `plan`: false when the payment was confirmed before the batch. */
  batchHoldsPayment: boolean;
  /**
   * The lowest block in which a receipt can prove the payment of the batch:
   * the block after the chain tip that the caller read before the batch
   * request. A receipt of the payment in a lower block is an older transfer,
   * and the result is then `unknown`. A batch with no payment does not use it.
   */
  lowestPaymentBlock: bigint;
}

/**
 * The result of a subscription batch that the wallet accepted, or may have
 * accepted. `payment` is the payment that the node's own receipt of a
 * transaction of the batch proves, and `null` when the batch holds no
 * payment.
 *
 * - `completed`: a read at `block` shows each step complete.
 * - `steps_absent`: a read at `block` shows `absentSteps` still absent. The
 *   payment is confirmed.
 * - `setup_state_unread`: the node's receipt proves `payment`, and the read
 *   of the setup state after it failed. The state of the other steps is not
 *   known.
 * - `pending`: the batch `batchId` is not final yet, or the node does not
 *   know yet the receipt that the status of the wallet names as the proof.
 * - `nothing_landed`: the atomic batch `batchId` failed completely, and no
 *   receipt proves the payment. The chain is as it was before the batch.
 * - `unknown`: no rule gives a definite result for the batch `batchId`, also
 *   when the node's receipt does not hold the transfer that the status of
 *   the wallet claims, and when that receipt is in a block below the lowest
 *   payment block of the read. This never means that the payment was not
 *   made.
 * - `unknown_to_wallet`: the wallet answered that it does not know the
 *   identifier `batchId` (EIP-5792 code 5730). A wallet can lose a batch that
 *   it accepted, so this also never means that the payment was not made.
 * - `unexpected_commitment`: after a final batch the chain holds
 *   `commitment`, which the plan does not expect.
 */
export type Erc20AllowSubscriptionBatchResult =
  | { kind: "completed"; block: bigint; payment: Erc20AllowSubscriptionConfirmedStep | null }
  | {
      kind: "steps_absent";
      block: bigint;
      payment: Erc20AllowSubscriptionConfirmedStep | null;
      absentSteps: Exclude<Erc20AllowSubscriptionStep, "payment">[];
    }
  | { kind: "setup_state_unread"; payment: Erc20AllowSubscriptionConfirmedStep }
  | { kind: "pending"; batchId: string }
  | { kind: "nothing_landed"; batchId: string }
  | { kind: "unknown"; batchId: string }
  | { kind: "unknown_to_wallet"; batchId: string }
  | { kind: "unexpected_commitment"; commitment: OnChainDsl; payment: Erc20AllowSubscriptionConfirmedStep | null };

/**
 * What became of a subscription setup in one batch: an
 * {@link Erc20AllowSubscriptionBatchResult}, or an end before the wallet
 * accepted any batch.
 *
 * - `batch_refused`: the wallet refused the batch before it accepted it, for
 *   a reason other than the payer's rejection, with the error `code` of the
 *   wallet; `null` when the wallet client has no batch methods. Nothing was
 *   sent.
 * - `stopped_before_request`: the wallet was not asked.
 * - `attestation_lapsed`: the attestation of the staged document lapsed
 *   before the request of a batch that holds the commit. Stage the document
 *   again, and run the setup with the new staged document.
 * - `completed` and `unexpected_commitment` can also come before any
 *   request, from the first read, with `payment` `null`.
 */
export type Erc20AllowSubscriptionBatchOutcome =
  | Erc20AllowSubscriptionBatchResult
  | { kind: "batch_refused"; code: number | null }
  | { kind: "stopped_before_request"; reason: OwnerRequestStopReason }
  | { kind: "attestation_lapsed" };

/** The text of an {@link Erc20AllowNotLiveError}: what stops the delegation. */
function erc20AllowNotLiveMessage(reason: Erc20AllowNotLiveReason): string {
  switch (reason.kind) {
    case "blocked":
      return "the owner has blocked the ERC20Allow adapter";
    case "allowance_zero":
      return `token ${reason.token} has no allowance to the ERC20Allow adapter`;
    case "cap_exhausted":
      return `the cap of token ${reason.token} has no room left in its window`;
  }
}

/** The delegation is not live, and a commit cannot make it live. */
export class Erc20AllowNotLiveError extends Error {
  readonly reason: Erc20AllowNotLiveReason;

  constructor(reason: Erc20AllowNotLiveReason) {
    super(erc20AllowNotLiveMessage(reason));
    this.name = "Erc20AllowNotLiveError";
    this.reason = reason;
  }
}

/** A send or an exchange input of the document names no token that the SDK can read; `rule` is `null` when the document itself cannot be read. */
export class Erc20AllowSpentTokenUnnamedError extends Error {
  readonly rule: string | null;

  constructor(rule: string | null) {
    super(
      rule === null
        ? "the SDK cannot read the tokens this document spends"
        : `rule ${rule} spends a value that names no token; write a literal amount, or a share under a token range`,
    );
    this.name = "Erc20AllowSpentTokenUnnamedError";
    this.rule = rule;
  }
}

/** A swap of rule `rule` sells or buys `token`, the chain's native coin, which the adapter cannot pull and the leg does not pay out. */
export class Erc20AllowNativeSwapTokenError extends Error {
  readonly rule: string;
  /** Which side of the swap names the native coin. */
  readonly side: "sold" | "bought";
  readonly token: RoutingToken;

  constructor(rule: string, side: "sold" | "bought", token: RoutingToken) {
    super(`rule ${rule} uses the native coin ${token} as its ${side} swap token`);
    this.name = "Erc20AllowNativeSwapTokenError";
    this.rule = rule;
    this.side = side;
    this.token = token;
  }
}

/** Rule `rule` swaps, and `adapter`, this chain's ERC20Allow adapter, answers no swap executor, so the engine cannot run the swap. */
export class Erc20AllowSwapsNotServedError extends Error {
  readonly rule: string;
  readonly adapter: Hex;

  constructor(rule: string, adapter: Hex) {
    super(
      `rule ${rule} swaps, but the ERC20Allow adapter ${adapter} answers no swap executor, so the engine cannot run the swap`,
    );
    this.name = "Erc20AllowSwapsNotServedError";
    this.rule = rule;
    this.adapter = adapter;
  }
}

/** The read of `swapExecutor()` from `adapter` failed for a reason other than a revert, so whether it runs swaps is not known; `cause` is the failure. */
export class Erc20AllowSwapSupportUnreadError extends Error {
  readonly adapter: Hex;

  constructor(adapter: Hex, cause: unknown) {
    super(`the SDK could not read whether the ERC20Allow adapter ${adapter} runs swaps; try again`, { cause });
    this.name = "Erc20AllowSwapSupportUnreadError";
    this.adapter = adapter;
  }
}

/**
 * A staged value whose `field` is not the one of its own text: its
 * `commitment` is not `keccak256(salt ‖ yaml)` of its `salt` and `yaml`, or
 * its `tokens` are not tokens(D) of its `yaml`, in order.
 */
export class Erc20AllowStagedDocumentMismatchError extends Error {
  readonly field: "commitment" | "tokens";

  constructor(field: "commitment" | "tokens") {
    super(
      field === "commitment"
        ? "the staged commitment is not the commitment of the staged text and salt; stage the document again"
        : "the staged tokens are not the tokens of the staged text; stage the document again",
    );
    this.name = "Erc20AllowStagedDocumentMismatchError";
    this.field = field;
  }
}
