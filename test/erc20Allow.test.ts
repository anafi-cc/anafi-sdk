import {
  type BaseError,
  CallExecutionError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  HttpRequestError,
  numberToHex,
  pad,
  RpcRequestError,
  toEventSelector,
  zeroAddress,
} from "viem";
import { describe, expect, it, vi } from "vitest";
import vectors from "./vectors.json";
import { ANAFI_ERC20_ALLOW_ADAPTER_ABI } from "../src/abi";
import type { AdapterPublicClient } from "../src/adapters";
import {
  buildErc20AllowClearCapsCalldata,
  buildErc20AllowCommitTransaction,
  buildErc20AllowSetBlockedCalldata,
  buildErc20AllowSetCapsCalldata,
  buildErc20AllowSubscriptionCalls,
  buildErc20ApproveCalldata,
  ERC20_ALLOW_UNLIMITED_ALLOWANCE,
  classifyErc20AllowSubscriptionBatchStatus,
  erc20AllowCapAfterSetCaps,
  erc20AllowDocumentTokenSymbols,
  erc20AllowNotLiveReason,
  Erc20AllowSwapSupportUnreadError,
  findErc20AllowDocumentRefusal,
  isUnlimitedErc20Allowance,
  readErc20AllowDelegation,
  readErc20AllowSwapSupport,
  type Erc20AllowCap,
  type Erc20AllowDelegation,
  type Erc20AllowSubscriptionCall,
  type Erc20AllowSubscriptionPlan,
  type Erc20AllowSubscriptionStep,
} from "../src/erc20Allow";
import { buildErc20TransferCalldata } from "../src/erc20Payment";
import type { Hex, OnChainDsl } from "../src/types";

const ADAPTER = `0x${"23".repeat(20)}` as Hex;
const ACCOUNT = `0x${"ee".repeat(20)}` as Hex;
const USDC = `0x${"33".repeat(20)}` as Hex;
const USDT0 = `0x${"44".repeat(20)}` as Hex;

/** The answer of `capOf` for one token: `[isSet, limit, periodSeconds, spentInPeriod]`. */
type CapOfAnswer = readonly [boolean, bigint, number, bigint];

/**
 * A spy public client that answers `isBlocked`, `allowance` and `capOf` from
 * fixed tables keyed by token, and records each read.
 */
function buildSpyDelegationPublicClient(chain: {
  blocked?: boolean;
  allowances: Record<Hex, bigint>;
  caps: Record<Hex, CapOfAnswer>;
}): AdapterPublicClient {
  return {
    readContract: vi.fn(async ({ address, functionName, args }) => {
      if (functionName === "isBlocked") return chain.blocked ?? false;
      if (functionName === "allowance") return chain.allowances[address];
      if (functionName === "capOf") return chain.caps[args?.[1] as Hex];
      throw new Error(`unexpected read ${functionName}`);
    }),
    getCode: vi.fn(),
    getBlockNumber: vi.fn().mockResolvedValue(10n),
  };
}

/** A delegation read at block 7 with one row per given token, blocked when `blocked` holds. */
function buildDelegation(tokens: Erc20AllowDelegation["tokens"], blocked = false): Erc20AllowDelegation {
  return { blocked, tokens, block: 7n };
}

describe("ERC20Allow calldata", () => {
  /** The approval calldata equals the bytes that the Rust client builds. */
  it("buildErc20ApproveCalldata reproduces erc20ApproveCall", () => {
    const vector = vectors.erc20ApproveCall;
    expect(buildErc20ApproveCalldata(vector.spender as Hex, BigInt(vector.amount))).toBe(vector.expected);
  });

  /** The block-switch calldata equals the bytes that the Rust client builds. */
  it("buildErc20AllowSetBlockedCalldata reproduces erc20AllowSetBlockedCall", () => {
    const vector = vectors.erc20AllowSetBlockedCall;
    expect(buildErc20AllowSetBlockedCalldata(vector.blocked === "true")).toBe(vector.expected);
  });

  /** The caps calldata of 2 entries, in the vector order, equals the bytes that the Rust client builds. */
  it("buildErc20AllowSetCapsCalldata reproduces erc20AllowSetCapsCall", () => {
    const vector = vectors.erc20AllowSetCapsCall;
    expect(
      buildErc20AllowSetCapsCalldata([
        { token: vector.token0 as Hex, limit: BigInt(vector.limit0), periodSeconds: Number(vector.periodSeconds0) },
        { token: vector.token1 as Hex, limit: BigInt(vector.limit1), periodSeconds: Number(vector.periodSeconds1) },
      ]),
    ).toBe(vector.expected);
  });

  /** The cap-clear calldata equals the bytes that the Rust client builds. */
  it("buildErc20AllowClearCapsCalldata reproduces erc20AllowClearCapsCall", () => {
    const vector = vectors.erc20AllowClearCapsCall;
    expect(buildErc20AllowClearCapsCalldata([vector.token0 as Hex, vector.token1 as Hex])).toBe(vector.expected);
  });

  /** The plain commit goes from the owner to the DSL registry with the calldata that the Rust client builds. */
  it("buildErc20AllowCommitTransaction reproduces erc20AllowCommitTransaction", () => {
    const vector = vectors.erc20AllowCommitTransaction;
    expect(
      buildErc20AllowCommitTransaction({
        owner: vector.owner as Hex,
        dslRegistry: vector.dslRegistry as Hex,
        commitment: vector.commitment as Hex,
        validUntil: BigInt(vector.validUntil),
        engineSig: vector.engineSig as Hex,
        adapter: vector.adapter as Hex,
      }),
    ).toEqual({ from: vector.owner, to: vector.to, data: vector.data });
  });
});

describe("erc20AllowNotLiveReason", () => {
  /** The block switch wins over a token with no allowance. */
  it("erc20AllowNotLiveReason answers blocked before each token reason", () => {
    const delegation = buildDelegation([{ token: USDC, allowance: 0n, cap: null }], true);
    expect(erc20AllowNotLiveReason(delegation, [USDC])).toEqual({ kind: "blocked" });
  });

  /** The first token in order with allowance 0 is named, and a token the read did not cover counts as allowance 0. */
  it("erc20AllowNotLiveReason answers allowance_zero for the first token with no allowance", () => {
    const delegation = buildDelegation([
      { token: USDC, allowance: 5n, cap: null },
      { token: USDT0, allowance: 0n, cap: null },
    ]);
    expect(erc20AllowNotLiveReason(delegation, [USDC, USDT0])).toEqual({ kind: "allowance_zero", token: USDT0 });
    const unread = `0x${"55".repeat(20)}` as Hex;
    expect(erc20AllowNotLiveReason(delegation, [unread, USDT0])).toEqual({ kind: "allowance_zero", token: unread });
  });

  /** A cap whose spend reaches its limit has no room; one unit below it still has room. */
  it("erc20AllowNotLiveReason answers cap_exhausted when spentInPeriod reaches the limit", () => {
    const capped = (spentInPeriod: bigint) =>
      buildDelegation([{ token: USDC, allowance: 100n, cap: { limit: 10n, periodSeconds: 86_400, spentInPeriod } }]);
    expect(erc20AllowNotLiveReason(capped(10n), [USDC])).toEqual({ kind: "cap_exhausted", token: USDC });
    expect(erc20AllowNotLiveReason(capped(9n), [USDC])).toBeNull();
  });

  /** A cap of limit 0 has no room even with nothing spent. */
  it("erc20AllowNotLiveReason treats a cap of limit 0 as no room", () => {
    const delegation = buildDelegation([
      { token: USDC, allowance: 100n, cap: { limit: 0n, periodSeconds: 3_600, spentInPeriod: 0n } },
    ]);
    expect(erc20AllowNotLiveReason(delegation, [USDC])).toEqual({ kind: "cap_exhausted", token: USDC });
  });

  /** An unblocked account with an allowance and cap room on each token is live; addresses compare without regard to case. */
  it("erc20AllowNotLiveReason answers null for a live delegation", () => {
    const lowercaseToken = `0x${"ab".repeat(20)}` as Hex;
    const delegation = buildDelegation([
      { token: USDC, allowance: 1n, cap: { limit: 10n, periodSeconds: 86_400, spentInPeriod: 0n } },
      { token: lowercaseToken, allowance: 2n, cap: null },
    ]);
    expect(erc20AllowNotLiveReason(delegation, [USDC, `0x${"AB".repeat(20)}` as Hex])).toBeNull();
  });
});

describe("readErc20AllowDelegation", () => {
  /** Each read pins the one block that `at` names, and the delegation names that block. */
  it("readErc20AllowDelegation reads every value at one block", async () => {
    const publicClient = buildSpyDelegationPublicClient({
      allowances: { [USDC]: 7n, [USDT0]: 0n },
      caps: { [USDC]: [true, 10n, 86_400, 3n], [USDT0]: [false, 0n, 0, 0n] },
    });
    const delegation = await readErc20AllowDelegation({
      publicClient,
      adapter: ADAPTER,
      account: ACCOUNT,
      tokens: [USDC, USDT0],
      at: { block: 7n, deadline: Date.now() + 20_000 },
    });
    expect(delegation).toEqual({
      blocked: false,
      tokens: [
        { token: USDC, allowance: 7n, cap: { limit: 10n, periodSeconds: 86_400, spentInPeriod: 3n } },
        { token: USDT0, allowance: 0n, cap: null },
      ],
      block: 7n,
    });
    const calls = vi.mocked(publicClient.readContract).mock.calls.map(([call]) => call);
    expect(calls).toHaveLength(5);
    expect(calls.map((call) => call.blockNumber)).toEqual([7n, 7n, 7n, 7n, 7n]);
    expect(calls.filter((call) => call.functionName === "allowance").map((call) => [call.address, call.args])).toEqual([
      [USDC, [ACCOUNT, ADAPTER]],
      [USDT0, [ACCOUNT, ADAPTER]],
    ]);
    expect(calls.filter((call) => call.functionName !== "allowance").every((call) => call.address === ADAPTER)).toBe(
      true,
    );
    expect(publicClient.getBlockNumber).not.toHaveBeenCalled();
  });

  /** A cap whose `isSet` is false reads as no cap, whatever its other fields say. */
  it("readErc20AllowDelegation answers cap null when capOf says isSet false", async () => {
    const publicClient = buildSpyDelegationPublicClient({
      blocked: true,
      allowances: { [USDC]: 1n },
      caps: { [USDC]: [false, 10n, 86_400, 10n] },
    });
    const delegation = await readErc20AllowDelegation({
      publicClient,
      adapter: ADAPTER,
      account: ACCOUNT,
      tokens: [USDC],
      at: 9n,
    });
    expect(delegation).toEqual({ blocked: true, tokens: [{ token: USDC, allowance: 1n, cap: null }], block: 9n });
  });

  /** An answer of the wrong shape fails the read rather than passing through as a fact. */
  it("readErc20AllowDelegation refuses a capOf answer of the wrong shape", async () => {
    const publicClient = buildSpyDelegationPublicClient({
      allowances: { [USDC]: 1n },
      caps: { [USDC]: [true, 10n, 86_400] as unknown as CapOfAnswer },
    });
    await expect(
      readErc20AllowDelegation({ publicClient, adapter: ADAPTER, account: ACCOUNT, tokens: [USDC], at: 9n }),
    ).rejects.toThrow(/capOf/);
  });
});

describe("isUnlimitedErc20Allowance", () => {
  /** An approval of max reads unlimited after the pulls that lower it, and a finite approval reads finite. */
  it("reads an allowance of at least 2^255 as unlimited", () => {
    expect(isUnlimitedErc20Allowance(ERC20_ALLOW_UNLIMITED_ALLOWANCE)).toBe(true);
    expect(isUnlimitedErc20Allowance(ERC20_ALLOW_UNLIMITED_ALLOWANCE - 25_000_000n)).toBe(true);
    expect(isUnlimitedErc20Allowance(2n ** 255n)).toBe(true);
    expect(isUnlimitedErc20Allowance(2n ** 255n - 1n)).toBe(false);
    expect(isUnlimitedErc20Allowance(1_000_000_000_000n)).toBe(false);
    expect(isUnlimitedErc20Allowance(0n)).toBe(false);
  });
});

describe("erc20AllowDocumentTokenSymbols", () => {
  /** tokens(D) keeps the order of the spent tokens and adds the fee token last, one time, and only when no action spends it. */
  it("lists the spent tokens in order, then a new fee token", () => {
    expect(erc20AllowDocumentTokenSymbols({ feeToken: "USDC", spentTokens: ["USDT0", "WBTC"] })).toEqual([
      "USDT0",
      "WBTC",
      "USDC",
    ]);
    expect(erc20AllowDocumentTokenSymbols({ feeToken: "USDC", spentTokens: ["USDC", "USDT0"] })).toEqual([
      "USDC",
      "USDT0",
    ]);
    expect(erc20AllowDocumentTokenSymbols({ feeToken: null, spentTokens: ["USDT0"] })).toEqual(["USDT0"]);
  });
});

describe("findErc20AllowDocumentRefusal", () => {
  const WBTC = `0x${"55".repeat(20)}` as Hex;
  /**
   * A chain whose native coin is ETH, whose ERC-20 table holds USDC, USDT0
   * and WBTC, and whose adapter runs swaps; LINK is a known symbol with no row.
   */
  const CHAIN_FACTS = {
    native: "ETH",
    erc20s: [
      { symbol: "USDC", address: USDC },
      { symbol: "USDT0", address: USDT0 },
      { symbol: "WBTC", address: WBTC },
    ],
    swapSupport: "served",
  } as const;
  const PAYEE = "0x1111111111111111111111111111111111111111";
  /** A document of the rules `rules`, each a name and one action as a YAML flow map, under a transfer trigger with no range. */
  const documentWithRules = (...rules: [name: string, action: string][]) =>
    `global:\n  fees_method: {type: fixed_token, token: USDC}\nrules:\n${rules
      .map(([name, action]) => `  ${name}:\n    trigger: {type: incoming_tx}\n    actions:\n      - ${action}\n`)
      .join("")}`;
  const swap = (input: string, output: string) => `{type: exchange, in: "${input}", out: ${output}}`;
  const send = (value: string) => `{type: send_one, to: "${PAYEE}", value: "${value}"}`;

  /** A text that the normal layout refuses has no tokens to weigh. */
  it("answers unreadable for a text the normalizer refuses", () => {
    expect(findErc20AllowDocumentRefusal("rules: [unclosed", CHAIN_FACTS)).toEqual({ kind: "unreadable" });
  });

  /** The first value that names no token answers, with its rule and whether a send or a swap holds it. */
  it("names an unnamed send token and an unnamed sold token apart", () => {
    expect(findErc20AllowDocumentRefusal(documentWithRules(["pay", send("trigger.value")]), CHAIN_FACTS)).toEqual({
      kind: "unnamed_send_token",
      rule: "pay",
    });
    expect(
      findErc20AllowDocumentRefusal(documentWithRules(["trade", swap("trigger.value", "WBTC")]), CHAIN_FACTS),
    ).toEqual({ kind: "unnamed_sold_token", rule: "trade" });
  });

  /** The native coin on either side of a swap answers with the swap's rule. */
  it("answers the native coin as a sold and as a bought token", () => {
    expect(findErc20AllowDocumentRefusal(documentWithRules(["trade", swap("1 ETH", "WBTC")]), CHAIN_FACTS)).toEqual({
      kind: "native_sold_token",
      rule: "trade",
      token: "ETH",
    });
    expect(findErc20AllowDocumentRefusal(documentWithRules(["trade", swap("1 USDC", "ETH")]), CHAIN_FACTS)).toEqual({
      kind: "native_bought_token",
      rule: "trade",
      token: "ETH",
    });
  });

  /** A sold native coin answers before a bought one, also when the swap that buys it comes first in the document. */
  it("answers a later swap that sells the native coin before an earlier swap that buys it", () => {
    const yaml = documentWithRules(["buy_native", swap("1 USDC", "ETH")], ["sell_native", swap("1 ETH", "WBTC")]);
    expect(findErc20AllowDocumentRefusal(yaml, CHAIN_FACTS)).toEqual({
      kind: "native_sold_token",
      rule: "sell_native",
      token: "ETH",
    });
  });

  /** A bought symbol outside the SDK's vocabulary is `null`, never the native coin; a known symbol with no row is named. */
  it("answers a bought token that the chain's ERC-20 table does not hold", () => {
    expect(findErc20AllowDocumentRefusal(documentWithRules(["trade", swap("1 USDC", "DOGE")]), CHAIN_FACTS)).toEqual({
      kind: "bought_token_not_configured",
      rule: "trade",
      token: null,
    });
    expect(findErc20AllowDocumentRefusal(documentWithRules(["trade", swap("1 USDC", "LINK")]), CHAIN_FACTS)).toEqual({
      kind: "bought_token_not_configured",
      rule: "trade",
      token: "LINK",
    });
  });

  /** A native send answers after the swap causes, so a sold native coin is never read as a send. */
  it("answers a send of the native coin, and a swap cause before it", () => {
    expect(findErc20AllowDocumentRefusal(documentWithRules(["pay", send("1 ETH")]), CHAIN_FACTS)).toEqual({
      kind: "native_send_token",
      token: "ETH",
    });
    const yaml = documentWithRules(["pay", send("1 ETH")], ["trade", swap("1 USDC", "LINK")]);
    expect(findErc20AllowDocumentRefusal(yaml, CHAIN_FACTS)).toEqual({
      kind: "bought_token_not_configured",
      rule: "trade",
      token: "LINK",
    });
  });

  /** A swap between 2 ERC-20 tokens of the table, beside an ERC-20 send, has no refusal. */
  it("answers null for sends and swaps of ERC-20 tokens of the table", () => {
    const yaml = documentWithRules(["pay", send("1 USDT0")], ["trade", swap("1 USDC", "WBTC")]);
    expect(findErc20AllowDocumentRefusal(yaml, CHAIN_FACTS)).toBeNull();
  });

  /** A swap needs an adapter that runs swaps: one that does not, and one not read yet, each answer the first swap's rule. */
  it("answers the first swap where the adapter runs no swap or is not read", () => {
    const yaml = documentWithRules(["pay", send("1 USDT0")], ["trade", swap("1 USDC", "WBTC")]);
    expect(findErc20AllowDocumentRefusal(yaml, { ...CHAIN_FACTS, swapSupport: "not_served" })).toEqual({
      kind: "swaps_not_served",
      rule: "trade",
    });
    expect(findErc20AllowDocumentRefusal(yaml, { ...CHAIN_FACTS, swapSupport: null })).toEqual({
      kind: "swap_support_unread",
      rule: "trade",
    });
  });

  /** The token causes come first, so a swap of the native coin names the coin also where the adapter runs no swap. */
  it("answers a token cause before the swap support", () => {
    const yaml = documentWithRules(["trade", swap("1 ETH", "WBTC")]);
    expect(findErc20AllowDocumentRefusal(yaml, { ...CHAIN_FACTS, swapSupport: "not_served" })).toEqual({
      kind: "native_sold_token",
      rule: "trade",
      token: "ETH",
    });
  });

  /** A document with no swap does not weigh the swap support. */
  it("answers null for a document with no swap, whatever the swap support", () => {
    const yaml = documentWithRules(["pay", send("1 USDT0")]);
    expect(findErc20AllowDocumentRefusal(yaml, { ...CHAIN_FACTS, swapSupport: "not_served" })).toBeNull();
    expect(findErc20AllowDocumentRefusal(yaml, { ...CHAIN_FACTS, swapSupport: null })).toBeNull();
  });
});

describe("readErc20AllowSwapSupport", () => {
  const EXECUTOR = `0x${"66".repeat(20)}` as Hex;
  const NODE_URL = "http://node.invalid";

  /** A public client whose `swapExecutor()` read answers `answer`, or throws it when it is an `Error`. */
  function swapExecutorClient(answer: unknown): AdapterPublicClient {
    return {
      readContract: vi.fn(async ({ functionName }) => {
        if (functionName !== "swapExecutor") throw new Error(`unexpected read ${functionName}`);
        if (answer instanceof Error) throw answer;
        return answer;
      }),
      getCode: vi.fn(),
      getBlockNumber: vi.fn(),
    };
  }

  /** The error that viem raises around `cause` for a failed `swapExecutor()` read. */
  function failedSwapExecutorRead(cause: BaseError): ContractFunctionExecutionError {
    return new ContractFunctionExecutionError(cause, {
      abi: ANAFI_ERC20_ALLOW_ADAPTER_ABI,
      functionName: "swapExecutor",
      contractAddress: ADAPTER,
    });
  }

  /** The revert of an adapter with no `swapExecutor()`, as viem raises an empty revert of a node. */
  const EMPTY_REVERT = failedSwapExecutorRead(
    new ContractFunctionRevertedError({ abi: ANAFI_ERC20_ALLOW_ADAPTER_ABI, functionName: "swapExecutor", data: "0x" }),
  );
  /** A JSON-RPC revert answer, code 3, that viem did not read as a contract revert. */
  const RPC_REVERT = failedSwapExecutorRead(
    new CallExecutionError(
      new RpcRequestError({ body: {}, error: { code: 3, message: "execution reverted" }, url: NODE_URL }),
      {},
    ),
  );
  /** A transport fault: the node did not answer. */
  const TRANSPORT_FAULT = failedSwapExecutorRead(new HttpRequestError({ url: NODE_URL, details: "fetch failed" }));
  /** A JSON-RPC error answer that is not a revert: the node limits the rate of requests. */
  const RATE_LIMITED = failedSwapExecutorRead(
    new RpcRequestError({ body: {}, error: { code: -32005, message: "rate limited" }, url: NODE_URL }),
  );

  /** A non-zero executor runs swaps, and the read goes to the adapter at the latest block. */
  it("answers served for a non-zero executor", async () => {
    const publicClient = swapExecutorClient(EXECUTOR);
    await expect(readErc20AllowSwapSupport({ publicClient, adapter: ADAPTER })).resolves.toBe("served");
    expect(vi.mocked(publicClient.readContract).mock.calls.map(([call]) => [call.address, call.blockNumber])).toEqual([
      [ADAPTER, undefined],
    ]);
  });

  /** The zero address and a revert, which an adapter with no such function gives, each answer not_served. */
  it.each([
    ["the zero address", zeroAddress],
    ["an empty contract revert", EMPTY_REVERT],
    ["a JSON-RPC revert answer", RPC_REVERT],
  ])("answers not_served for %s", async (_, answer) => {
    await expect(
      readErc20AllowSwapSupport({ publicClient: swapExecutorClient(answer), adapter: ADAPTER }),
    ).resolves.toBe("not_served");
  });

  /** A read that fails for another reason, or an answer that is not an address, is never taken as an answer. */
  it.each([
    ["a transport fault", TRANSPORT_FAULT],
    ["a JSON-RPC error that is not a revert", RATE_LIMITED],
    ["an answer that is not an address", 7n],
  ])("throws Erc20AllowSwapSupportUnreadError for %s", async (_, answer) => {
    const error = await readErc20AllowSwapSupport({ publicClient: swapExecutorClient(answer), adapter: ADAPTER }).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Erc20AllowSwapSupportUnreadError);
    expect(error).toMatchObject({ adapter: ADAPTER });
  });
});

describe("erc20AllowCapAfterSetCaps", () => {
  /** The cap that each test sets: 30 units in each window of 30 days. */
  const ENTRY = { token: USDC, limit: 30n, periodSeconds: 30 * 86_400 };

  /** A token with no cap gets the new cap with nothing spent. */
  it("answers the new cap with nothing spent where no cap is set", () => {
    expect(erc20AllowCapAfterSetCaps(null, ENTRY)).toEqual({
      limit: 30n,
      periodSeconds: 30 * 86_400,
      spentInPeriod: 0n,
    });
  });

  /** The adapter keeps the spent amount when only the limit changes, so a lower limit can leave no room. */
  it("keeps the spent amount when the window length stays the same", () => {
    const current: Erc20AllowCap = { limit: 10n, periodSeconds: 30 * 86_400, spentInPeriod: 10n };
    expect(erc20AllowCapAfterSetCaps(current, ENTRY)).toEqual({
      limit: 30n,
      periodSeconds: 30 * 86_400,
      spentInPeriod: 10n,
    });
  });

  /** A new window length starts a new window, with nothing spent. */
  it("starts with nothing spent when the window length changes", () => {
    const current: Erc20AllowCap = { limit: 10n, periodSeconds: 3_600, spentInPeriod: 10n };
    expect(erc20AllowCapAfterSetCaps(current, ENTRY)).toEqual({
      limit: 30n,
      periodSeconds: 30 * 86_400,
      spentInPeriod: 0n,
    });
  });
});

describe("buildErc20AllowSubscriptionCalls", () => {
  const PAYEE = `0x${"66".repeat(20)}` as Hex;
  const DSL_REGISTRY = `0x${"12".repeat(20)}` as Hex;
  const AMOUNT = 10_000_000n;
  const STAGED_COMMITMENT = `0x${"ab".repeat(32)}` as Hex;
  const EARLIER_COMMITMENT = `0x${"78".repeat(32)}` as Hex;
  const OTHER_COMMITMENT = `0x${"79".repeat(32)}` as Hex;
  const ENGINE_SIG = `0x${"55".repeat(65)}` as Hex;
  const VALID_UNTIL = 2_000_000_000;
  /** The target cap: 3 payments in each window of 30 days. */
  const CAP = { token: USDC, limit: 3n * AMOUNT, periodSeconds: 30 * 86_400 };

  /** A monthly payment of 10 USDC from {@link ACCOUNT}, with an earlier commitment that the caller staged for it. */
  const PLAN: Erc20AllowSubscriptionPlan = {
    token: USDC,
    payee: PAYEE,
    amount: AMOUNT,
    cap: CAP,
    staged: {
      account: ACCOUNT,
      adapter: ADAPTER,
      yaml: "rules: {}",
      salt: `0x${"44".repeat(32)}` as Hex,
      commitment: STAGED_COMMITMENT,
      engineSig: ENGINE_SIG,
      attestationValidUntilUnixSeconds: VALID_UNTIL,
      warnings: [],
      tokens: [{ symbol: "USDC", address: USDC }],
      approvals: [],
    },
    expectedCommitments: [EARLIER_COMMITMENT],
  };

  /** Each call of the setup, built by the calldata builders that the vectors pin. */
  const CALL_OF_STEP: Record<Erc20AllowSubscriptionStep, Erc20AllowSubscriptionCall> = {
    payment: { step: "payment", to: USDC, data: buildErc20TransferCalldata(PAYEE, AMOUNT) },
    allowance_reset: { step: "allowance_reset", to: USDC, data: buildErc20ApproveCalldata(ADAPTER, 0n) },
    approve: {
      step: "approve",
      to: USDC,
      data: buildErc20ApproveCalldata(ADAPTER, ERC20_ALLOW_UNLIMITED_ALLOWANCE),
    },
    cap: { step: "cap", to: ADAPTER, data: buildErc20AllowSetCapsCalldata([CAP]) },
    commit: {
      step: "commit",
      to: DSL_REGISTRY,
      data: buildErc20AllowCommitTransaction({
        owner: ACCOUNT,
        dslRegistry: DSL_REGISTRY,
        commitment: STAGED_COMMITMENT,
        validUntil: BigInt(VALID_UNTIL),
        engineSig: ENGINE_SIG,
        adapter: ADAPTER,
      }).data,
    },
  };

  /** Each allowance case, whether it needs the reset to zero, and whether it needs the approval. */
  const ALLOWANCE_CASES = [
    ["allowance zero", 0n, false, true],
    ["a finite allowance", 5_000_000n, true, true],
    ["an unlimited allowance lowered by pulls", ERC20_ALLOW_UNLIMITED_ALLOWANCE - 25_000_000n, false, false],
  ] as const;
  /** Each cap case, and whether it needs the cap call. */
  const CAP_CASES = [
    ["no cap", null, true],
    ["the target cap", { limit: CAP.limit, periodSeconds: CAP.periodSeconds, spentInPeriod: 7n }, false],
    ["a higher limit", { limit: CAP.limit + 1n, periodSeconds: CAP.periodSeconds, spentInPeriod: 0n }, false],
    ["a lower limit", { limit: CAP.limit - 1n, periodSeconds: CAP.periodSeconds, spentInPeriod: 0n }, true],
    ["a higher limit in another window", { limit: CAP.limit + 1n, periodSeconds: 86_400, spentInPeriod: 0n }, true],
    ["another window", { limit: CAP.limit, periodSeconds: 86_400, spentInPeriod: 0n }, true],
  ] as const;
  const COMBINATIONS = ALLOWANCE_CASES.flatMap(([allowanceLabel, allowance, needsReset, needsApprove]) =>
    CAP_CASES.flatMap(([capLabel, cap, needsCap]) =>
      [false, true].map(
        (paymentConfirmed) =>
          [
            `${allowanceLabel}, ${capLabel}, payment ${paymentConfirmed ? "confirmed" : "not confirmed"}`,
            allowance,
            cap as Erc20AllowCap | null,
            paymentConfirmed,
            [
              ...(paymentConfirmed ? [] : (["payment"] as const)),
              ...(needsReset ? (["allowance_reset"] as const) : []),
              ...(needsApprove ? (["approve"] as const) : []),
              ...(needsCap ? (["cap"] as const) : []),
              "commit" as const,
            ],
          ] as const,
      ),
    ),
  );

  /** The list keeps the fixed order and leaves out each step that the facts already satisfy. */
  it.each(COMBINATIONS)("lists the calls for %s", (_label, allowance, cap, paymentConfirmed, steps) => {
    expect(
      buildErc20AllowSubscriptionCalls({
        plan: PLAN,
        dslRegistry: DSL_REGISTRY,
        paymentConfirmed,
        chain: { allowance, cap, commitment: null },
      }),
    ).toEqual(steps.map((step) => CALL_OF_STEP[step]));
  });

  /** A chain commitment of the plan leaves out the commit; any other commitment keeps it, and the caller refuses that case. */
  it.each([
    ["no commitment", null, true],
    ["the staged commitment", { hash: STAGED_COMMITMENT, version: 1 }, false],
    ["an earlier commitment of the plan", { hash: EARLIER_COMMITMENT, version: 1 }, false],
    ["the staged commitment in upper case", { hash: `0x${"AB".repeat(32)}` as Hex, version: 2 }, false],
    ["another commitment", { hash: OTHER_COMMITMENT, version: 1 }, true],
  ] as const)("lists the commit for %s", (_label, commitment, listsCommit) => {
    const calls = buildErc20AllowSubscriptionCalls({
      plan: PLAN,
      dslRegistry: DSL_REGISTRY,
      paymentConfirmed: true,
      chain: {
        allowance: ERC20_ALLOW_UNLIMITED_ALLOWANCE,
        cap: { limit: CAP.limit, periodSeconds: CAP.periodSeconds, spentInPeriod: 0n },
        commitment: commitment as OnChainDsl | null,
      },
    });
    expect(calls).toEqual(listsCommit ? [CALL_OF_STEP.commit] : []);
  });
});

describe("classifyErc20AllowSubscriptionBatchStatus", () => {
  const PAYEE = `0x${"66".repeat(20)}` as Hex;
  const AMOUNT = 10_000_000n;
  const BATCH_TX_HASH = `0x${"88".repeat(32)}` as Hex;
  /** The payment that the batch holds: 10 USDC from {@link ACCOUNT} to the payee. */
  const TRANSFER = { token: USDC, from: ACCOUNT, to: PAYEE, amount: AMOUNT };

  /** The log that USDC emits for `Transfer(from, to, amount)`. */
  function buildTransferLog(to: Hex = PAYEE) {
    return {
      address: USDC,
      topics: [toEventSelector("Transfer(address,address,uint256)"), pad(ACCOUNT), pad(to)],
      data: numberToHex(AMOUNT, { size: 32 }),
    };
  }

  /** A receipt of the batch in viem's form, at `blockNumber`, with `logs`. */
  function buildReceipt(options: { status?: "success" | "reverted"; logs?: unknown[]; blockNumber?: bigint } = {}) {
    return {
      status: options.status ?? "success",
      logs: options.logs ?? [],
      blockNumber: options.blockNumber ?? 40n,
      blockHash: `0x${"99".repeat(32)}`,
      gasUsed: 21_000n,
      transactionHash: BATCH_TX_HASH,
    };
  }

  /** A calls status in the form of viem's `getCallsStatus`. */
  function buildStatus(statusCode: number, atomic: boolean, receipts: unknown[]) {
    const status = statusCode < 200 ? "pending" : statusCode < 300 ? "success" : "failure";
    return { id: "0x01", chainId: 31337, version: "2.0.0", statusCode, status, atomic, receipts };
  }

  const PROOF = buildReceipt({ logs: [buildTransferLog()], blockNumber: 41n });

  /** Rule 1 comes first: a pending batch is pending, also with a receipt that holds the proof. */
  it("answers pending for a pending status", () => {
    expect(classifyErc20AllowSubscriptionBatchStatus(buildStatus(100, true, []), TRANSFER)).toEqual({
      kind: "pending",
    });
    expect(classifyErc20AllowSubscriptionBatchStatus(buildStatus(100, false, [PROOF]), TRANSFER)).toEqual({
      kind: "pending",
    });
  });

  /** Rule 2: a receipt that holds the proof proves the payment, also in a batch that failed in part or was not atomic. */
  it.each([
    ["a confirmed atomic batch", 200, true],
    ["a partial failure", 600, false],
    ["a complete failure that is not atomic", 500, false],
  ] as const)("answers payment_proven for %s with the proof", (_label, statusCode, atomic) => {
    const later = buildReceipt({ blockNumber: 45n });
    expect(
      classifyErc20AllowSubscriptionBatchStatus(buildStatus(statusCode, atomic, [PROOF, later]), TRANSFER),
    ).toEqual({ kind: "payment_proven", txHash: BATCH_TX_HASH, blockNumber: 41n, lastReceiptBlock: 45n });
  });

  /** Rule 3: a complete failure of an atomic batch with no proof means that nothing landed. */
  it.each([400, 500])("answers nothing_landed for an atomic batch with status %s and no proof", (statusCode) => {
    const revertedWithLog = buildReceipt({ status: "reverted", logs: [buildTransferLog()] });
    expect(
      classifyErc20AllowSubscriptionBatchStatus(buildStatus(statusCode, true, [revertedWithLog]), TRANSFER),
    ).toEqual({ kind: "nothing_landed" });
  });

  /** Only the complete-failure codes 400 and 500 carry the guarantee; each other failure code of an atomic batch is unknown. */
  it.each([401, 499, 501, 599])("answers unknown for an atomic batch with status %s and no receipts", (statusCode) => {
    expect(classifyErc20AllowSubscriptionBatchStatus(buildStatus(statusCode, true, []), TRANSFER)).toEqual({
      kind: "unknown",
    });
  });

  /** Rule 4: each other case is unknown, and unknown never reads as not paid. */
  it.each([
    ["a complete failure that is not atomic", buildStatus(500, false, [])],
    ["a partial failure with no proof", buildStatus(600, false, [buildReceipt()])],
    ["a success with no proof", buildStatus(200, true, [buildReceipt()])],
    [
      "a success whose transfer pays another address",
      buildStatus(200, true, [buildReceipt({ logs: [buildTransferLog(ACCOUNT)] })]),
    ],
    ["a status code outside the known ranges", buildStatus(300, true, [])],
    ["no answer", undefined],
    ["an answer that is not an object", "0x01"],
    ["an answer with no status code", { atomic: true, receipts: [] }],
    ["an answer with no atomic flag", { statusCode: 500, receipts: [] }],
    ["a receipt with no block number", buildStatus(200, true, [{ ...PROOF, blockNumber: undefined }])],
    ["a receipt with a malformed transaction hash", buildStatus(200, true, [{ ...PROOF, transactionHash: "0x12" }])],
    [
      "a receipt whose log has no data",
      buildStatus(200, true, [{ ...PROOF, logs: [{ ...buildTransferLog(), data: null }] }]),
    ],
  ])("answers unknown for %s", (_label, status) => {
    expect(classifyErc20AllowSubscriptionBatchStatus(status, TRANSFER)).toEqual({ kind: "unknown" });
  });

  /** A batch with no payment moves no money, so each final status leaves the decision to the chain state. */
  it.each([
    ["a success", buildStatus(200, true, [buildReceipt({ blockNumber: 43n })]), 43n],
    ["a complete failure", buildStatus(500, true, []), null],
    ["a partial failure", buildStatus(600, false, [buildReceipt({ blockNumber: 44n })]), 44n],
  ] as const)("answers final_without_payment for %s of a batch with no payment", (_label, status, lastReceiptBlock) => {
    expect(classifyErc20AllowSubscriptionBatchStatus(status, null)).toEqual({
      kind: "final_without_payment",
      lastReceiptBlock,
    });
  });

  /** A batch with no payment is still pending or unknown by the same rules. */
  it("answers pending and unknown for a batch with no payment", () => {
    expect(classifyErc20AllowSubscriptionBatchStatus(buildStatus(100, true, []), null)).toEqual({ kind: "pending" });
    expect(classifyErc20AllowSubscriptionBatchStatus({ receipts: [] }, null)).toEqual({ kind: "unknown" });
  });
});
