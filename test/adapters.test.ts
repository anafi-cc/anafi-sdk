import { keccak256 } from "viem";
import { describe, expect, it, vi } from "vitest";
import { accountMatchesSafeAdapter, readClassifiedAccountAdapter, readLiveConfiguredAdapters } from "../src/adapters";
import type { AccountKind } from "../src/accounts";
import type { Hex } from "../src/types";

const REGISTRY = `0x${"11".repeat(20)}` as Hex;
const SAFE_ADAPTER = `0x${"22".repeat(20)}` as Hex;
const UNKNOWN_ADAPTER = `0x${"99".repeat(20)}` as Hex;
const ACCOUNT = `0x${"aa".repeat(20)}` as Hex;
const SINGLETON = `0x${"55".repeat(20)}` as Hex;
const PROXY_CODE = "0x60016002" as Hex;

describe("live configured adapter intersection", () => {
  it("ignores unknown listed rows", async () => {
    const client = {
      readContract: vi.fn().mockResolvedValue([SAFE_ADAPTER, UNKNOWN_ADAPTER]),
      getCode: vi.fn(),
      getBlockNumber: vi.fn(),
    };
    await expect(readLiveConfiguredAdapters(client, REGISTRY, { safe: SAFE_ADAPTER })).resolves.toEqual({ safe: SAFE_ADAPTER });
  });

  it("drops a configured row the registry does not list", async () => {
    const client = {
      readContract: vi.fn().mockResolvedValue([UNKNOWN_ADAPTER]),
      getCode: vi.fn(),
      getBlockNumber: vi.fn(),
    };
    await expect(readLiveConfiguredAdapters(client, REGISTRY, { safe: SAFE_ADAPTER })).resolves.toEqual({});
  });
});

describe("structural classification order", () => {
  it("rejects an account kind it does not serve", async () => {
    const client = {
      getBlockNumber: vi.fn().mockResolvedValue(10n),
      getCode: vi.fn().mockResolvedValue(PROXY_CODE),
      readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
        throw new Error(`unexpected ${functionName}`);
      }),
    };
    await expect(
      readClassifiedAccountAdapter({
        publicClient: client,
        registry: REGISTRY,
        configured: { safe: SAFE_ADAPTER },
        account: ACCOUNT,
        kind: "unknown" as AccountKind,
      }),
    ).rejects.toThrow(/unsupported account kind/);
    expect(client.readContract).not.toHaveBeenCalled();
  });

  it("does not trust masterCopy until Safe proxy runtime is admitted", async () => {
    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === "admittedSafeProxyCodehashes") return false;
      throw new Error(`must not read ${functionName}`);
    });
    const client = { readContract, getCode: vi.fn().mockResolvedValue(PROXY_CODE), getBlockNumber: vi.fn() };
    await expect(accountMatchesSafeAdapter(client, ACCOUNT, SAFE_ADAPTER, 10n)).resolves.toBe(false);
    expect(readContract).toHaveBeenCalledTimes(1);
  });

  it("checks a Safe singleton only after its runtime code hash", async () => {
    const readContract = vi.fn(async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "admittedSafeProxyCodehashes") return args?.[0] === keccak256(PROXY_CODE);
      if (functionName === "masterCopy") return SINGLETON;
      if (functionName === "admittedSafeSingletons") return args?.[0] === SINGLETON;
      throw new Error(`unexpected ${functionName}`);
    });
    const client = { readContract, getCode: vi.fn().mockResolvedValue(PROXY_CODE), getBlockNumber: vi.fn() };
    await expect(accountMatchesSafeAdapter(client, ACCOUNT, SAFE_ADAPTER, 10n)).resolves.toBe(true);
    expect(readContract.mock.calls.map(([call]) => call.functionName)).toEqual([
      "admittedSafeProxyCodehashes",
      "masterCopy",
      "admittedSafeSingletons",
    ]);
  });

  it("propagates provider failures instead of classifying them as negative", async () => {
    const client = {
      readContract: vi.fn(),
      getCode: vi.fn().mockRejectedValue(new Error("rpc unavailable")),
      getBlockNumber: vi.fn(),
    };
    await expect(accountMatchesSafeAdapter(client, ACCOUNT, SAFE_ADAPTER, 10n)).rejects.toThrow("rpc unavailable");
  });
});
