import { createPublicClient, custom, encodeErrorResult, encodeFunctionResult, numberToHex, parseAbi } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAtBlock, resolveReadBlock, type BlockReadOptions } from "../src/blockRead";
import type { Hex } from "../src/types";

const SAFE = `0x${"aa".repeat(20)}` as Hex;
const SAFE_NONCE_ABI = parseAbi(["function nonce() view returns (uint256)", "error NotOwner()"]);
const PINNED_BLOCK = 15n;
const NONCE_ANSWER = encodeFunctionResult({ abi: SAFE_NONCE_ABI, functionName: "nonce", result: 7n });
/** How the providers the dapp uses answer a call above their head. */
const BEHIND_NODE_ERROR = { code: -32000, message: "unsupported block number" };

/**
 * A real viem public client over a node that answers each `eth_call` with the
 * next of `answers`: a hex result, or a JSON-RPC error object. Records the
 * block each call named.
 */
function buildScriptedNodeClient(answers: (Hex | { code: number; message: string; data?: Hex })[]) {
  const calledBlocks: string[] = [];
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method, params }: { method: string; params: unknown[] }) {
          if (method !== "eth_call") throw new Error(`unexpected ${method}`);
          calledBlocks.push(params[1] as string);
          const answer = answers.shift();
          if (answer === undefined) throw new Error("the scripted node ran out of answers");
          if (typeof answer === "string") return answer;
          throw answer;
        },
      },
      { retryCount: 0 },
    ),
  });
  const readNonce = (blockNumber: bigint | undefined) => client.readContract({ address: SAFE, abi: SAFE_NONCE_ABI, functionName: "nonce", blockNumber });
  return { readNonce, calledBlocks };
}

function pinnedAt(options: Partial<BlockReadOptions> = {}): BlockReadOptions {
  return { block: PINNED_BLOCK, deadline: Date.now() + 20_000, ...options };
}

describe("resolveReadBlock", () => {
  it("reads at the node's tip when it is at or above the floor, and at the floor when the tip is below it", async () => {
    const node = { getBlockNumber: vi.fn().mockResolvedValue(20n) };
    await expect(resolveReadBlock(node, null)).resolves.toBe(20n);
    await expect(resolveReadBlock(node, 20n)).resolves.toBe(20n);
    await expect(resolveReadBlock(node, 12n)).resolves.toBe(20n);
    await expect(resolveReadBlock(node, 25n)).resolves.toBe(25n);
    expect(node.getBlockNumber).toHaveBeenCalledWith({ cacheTime: 0 });
  });
});

describe("readAtBlock under the retry rule", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks a node that answered a JSON-RPC error again at the same block, and returns the answer", async () => {
    const node = buildScriptedNodeClient([BEHIND_NODE_ERROR, BEHIND_NODE_ERROR, NONCE_ANSWER]);
    const reading = readAtBlock(pinnedAt(), node.readNonce);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(reading).resolves.toBe(7n);
    expect(node.calledBlocks).toEqual([numberToHex(PINNED_BLOCK), numberToHex(PINNED_BLOCK), numberToHex(PINNED_BLOCK)]);
  });

  it("asks again after an empty answer only where the account is known to have code", async () => {
    const unknownCode = buildScriptedNodeClient(["0x", NONCE_ANSWER]);
    await expect(readAtBlock(pinnedAt(), unknownCode.readNonce)).rejects.toThrow(/returned no data/);
    expect(unknownCode.calledBlocks).toHaveLength(1);

    const knownCode = buildScriptedNodeClient(["0x", NONCE_ANSWER]);
    const reading = readAtBlock(pinnedAt({ accountHasCode: true }), knownCode.readNonce);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(reading).resolves.toBe(7n);
    expect(knownCode.calledBlocks).toHaveLength(2);
  });

  it("asks again after an empty answer the caller names, only where the account is known to have code", async () => {
    const answers = [undefined, "0x6001" as Hex];
    const readCode = vi.fn(async () => answers.shift());
    const isEmptyCode = (code: Hex | undefined) => code === undefined;
    await expect(readAtBlock(pinnedAt(), readCode, isEmptyCode)).resolves.toBeUndefined();

    answers.unshift(undefined);
    const reading = readAtBlock(pinnedAt({ accountHasCode: true }), readCode, isEmptyCode);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(reading).resolves.toBe("0x6001");
  });

  it("stops with the last error once the deadline passes", async () => {
    const node = buildScriptedNodeClient(Array.from({ length: 20 }, () => BEHIND_NODE_ERROR));
    const reading = readAtBlock(pinnedAt({ deadline: Date.now() + 7_000 }), node.readNonce).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    const failure = await reading;
    expect(String(failure)).toMatch(/unsupported block number/);
    // Waits of 1 s, 2 s, 3 s, then the last 1 s left: five attempts inside 7 s.
    expect(node.calledBlocks).toHaveLength(5);
  });

  it("stops with the last error as soon as the signal aborts", async () => {
    const node = buildScriptedNodeClient(Array.from({ length: 20 }, () => BEHIND_NODE_ERROR));
    const controller = new AbortController();
    const reading = readAtBlock(pinnedAt({ signal: controller.signal }), node.readNonce).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_500);
    controller.abort();
    const failure = await reading;
    expect(String(failure)).toMatch(/unsupported block number/);
    expect(node.calledBlocks).toHaveLength(2);
  });

  it("ends at once on a revert that carries data", async () => {
    const node = buildScriptedNodeClient([
      { code: 3, message: "execution reverted", data: encodeErrorResult({ abi: SAFE_NONCE_ABI, errorName: "NotOwner" }) },
      NONCE_ANSWER,
    ]);
    await expect(readAtBlock(pinnedAt({ accountHasCode: true }), node.readNonce)).rejects.toThrow(/NotOwner/);
    expect(node.calledBlocks).toHaveLength(1);
  });
});
