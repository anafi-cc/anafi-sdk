/**
 * The ERC20Allow leg: the owner calls of a plain address, and the one-block
 * read of its delegation.
 *
 * An ERC20Allow account is a plain address, so each owner act is a plain
 * transaction that the address sends itself: the approval goes to the token,
 * the block switch and the caps go to `AnafiDelegationAdapterERC20Allow`, and
 * the commit goes to the DSL registry. Each calldata builder is byte-identical
 * to its twin in `core/client/src/erc20_allow.rs`.
 *
 * The delegation of one account is its block switch, and the allowance and
 * the cap of each token, all read at one block. {@link erc20AllowNotLiveReason}
 * is the one definition of a live delegation.
 *
 * The operation types and the errors of the client methods of this kind
 * (`stageErc20AllowDsl` and the others in `client.ts`) are here too.
 */
import { encodeFunctionData, maxUint256 } from "viem";
import { ANAFI_ERC20_ALLOW_ADAPTER_ABI, ERC20_APPROVAL_ABI } from "./abi";
import type { AdapterPublicClient } from "./adapters";
import { readAtBlock, type BlockReadOptions } from "./blockRead";
import { documentSendTokens } from "./document";
import { buildDslCommitCalldata } from "./dslCommit";
import type { Erc20Token, Hex, OnChainDsl, RoutingToken } from "./types";

/** The allowance that the dapp asks the owner to approve: `approve(adapter, max)`. */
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
 * of this kind whose sends `sends` names (`documentSendTokens`): each send
 * token in document order, then the fee token when no send names it. The
 * stage and the webapp's live check both read tokens(D) here.
 */
export function erc20AllowDocumentTokenSymbols(sends: {
  feeToken: RoutingToken | null;
  sendTokens: readonly RoutingToken[];
}): RoutingToken[] {
  return sends.feeToken === null || sends.sendTokens.includes(sends.feeToken)
    ? [...sends.sendTokens]
    : [...sends.sendTokens, sends.feeToken];
}

/**
 * Reads tokens(D) of `yaml` ({@link erc20AllowDocumentTokenSymbols}), each
 * token with its contract from `erc20s`, the chain's ERC-20 table. Refuses a
 * send whose token the layout reader cannot read, a document with no fee
 * token, and a token with no contract on this chain.
 */
export function readErc20AllowDocumentTokens(yaml: string, erc20s: readonly Erc20Token[]): Erc20Token[] {
  const named = documentSendTokens(yaml);
  if (named.kind !== "named") throw new Erc20AllowSendTokenUnnamedError(named.kind === "unnamed" ? named.rule : null);
  if (named.feeToken === null) throw new Error("an ERC20Allow document needs global.fees_method");
  return erc20AllowDocumentTokenSymbols(named).map((symbol) => {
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
  /** The engine's sanity findings, verbatim and in its order. */
  warnings: string[];
  /** tokens(D): each send token and the fee token, in document order, the fee token last when it is new. */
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

/** A send of the document names no token that the SDK can read; `rule` is `null` when the document itself cannot be read. */
export class Erc20AllowSendTokenUnnamedError extends Error {
  readonly rule: string | null;

  constructor(rule: string | null) {
    super(
      rule === null
        ? "the SDK cannot read the tokens of this document's sends"
        : `rule ${rule} sends a value that names no token; write a literal amount, or a share under a token range`,
    );
    this.name = "Erc20AllowSendTokenUnnamedError";
    this.rule = rule;
  }
}
