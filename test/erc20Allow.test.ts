import { describe, expect, it, vi } from "vitest";
import vectors from "./vectors.json";
import type { AdapterPublicClient } from "../src/adapters";
import {
  buildErc20AllowClearCapsCalldata,
  buildErc20AllowCommitTransaction,
  buildErc20AllowSetBlockedCalldata,
  buildErc20AllowSetCapsCalldata,
  buildErc20ApproveCalldata,
  ERC20_ALLOW_UNLIMITED_ALLOWANCE,
  erc20AllowDocumentTokenSymbols,
  erc20AllowNotLiveReason,
  isUnlimitedErc20Allowance,
  readErc20AllowDelegation,
  type Erc20AllowDelegation,
} from "../src/erc20Allow";
import type { Hex } from "../src/types";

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
  /** The approval calldata equals the bytes that `core/client` builds. */
  it("buildErc20ApproveCalldata reproduces erc20ApproveCall", () => {
    const vector = vectors.erc20ApproveCall;
    expect(buildErc20ApproveCalldata(vector.spender as Hex, BigInt(vector.amount))).toBe(vector.expected);
  });

  /** The block-switch calldata equals the bytes that `core/client` builds. */
  it("buildErc20AllowSetBlockedCalldata reproduces erc20AllowSetBlockedCall", () => {
    const vector = vectors.erc20AllowSetBlockedCall;
    expect(buildErc20AllowSetBlockedCalldata(vector.blocked === "true")).toBe(vector.expected);
  });

  /** The caps calldata of 2 entries, in the vector order, equals the bytes that `core/client` builds. */
  it("buildErc20AllowSetCapsCalldata reproduces erc20AllowSetCapsCall", () => {
    const vector = vectors.erc20AllowSetCapsCall;
    expect(
      buildErc20AllowSetCapsCalldata([
        { token: vector.token0 as Hex, limit: BigInt(vector.limit0), periodSeconds: Number(vector.periodSeconds0) },
        { token: vector.token1 as Hex, limit: BigInt(vector.limit1), periodSeconds: Number(vector.periodSeconds1) },
      ]),
    ).toBe(vector.expected);
  });

  /** The cap-clear calldata equals the bytes that `core/client` builds. */
  it("buildErc20AllowClearCapsCalldata reproduces erc20AllowClearCapsCall", () => {
    const vector = vectors.erc20AllowClearCapsCall;
    expect(buildErc20AllowClearCapsCalldata([vector.token0 as Hex, vector.token1 as Hex])).toBe(vector.expected);
  });

  /** The plain commit goes from the owner to the DSL registry with the calldata that `core/client` builds. */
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
  /** tokens(D) keeps the send order and adds the fee token last, one time, and only when no send names it. */
  it("lists the send tokens in order, then a new fee token", () => {
    expect(erc20AllowDocumentTokenSymbols({ feeToken: "USDC", sendTokens: ["USDT0", "WBTC"] })).toEqual([
      "USDT0",
      "WBTC",
      "USDC",
    ]);
    expect(erc20AllowDocumentTokenSymbols({ feeToken: "USDC", sendTokens: ["USDC", "USDT0"] })).toEqual([
      "USDC",
      "USDT0",
    ]);
    expect(erc20AllowDocumentTokenSymbols({ feeToken: null, sendTokens: ["USDT0"] })).toEqual(["USDT0"]);
  });
});
