import { keccak256 } from "viem";
import { describe, expect, it, vi } from "vitest";
import { accountMatchesDfAdapter, accountMatchesSafeAdapter, readClassifiedAccountAdapter, readLiveConfiguredAdapters } from "../src/adapters";
import type { AccountKind } from "../src/accounts";
import type { Hex } from "../src/types";

const REGISTRY = `0x${"11".repeat(20)}` as Hex;
const SAFE_ADAPTER = `0x${"22".repeat(20)}` as Hex;
const DF_ADAPTER = `0x${"33".repeat(20)}` as Hex;
const MANAGER = `0x${"44".repeat(20)}` as Hex;
const ACCOUNT = `0x${"aa".repeat(20)}` as Hex;
const SINGLETON = `0x${"55".repeat(20)}` as Hex;
const IMPLEMENTATION = `0x${"66".repeat(20)}` as Hex;
const PROXY_CODE = "0x60016002" as Hex;
const IMPLEMENTATION_CODE = "0x60036004" as Hex;

describe("live configured adapter intersection", () => {
  it("ignores unknown listed rows and configured rows that are not listed", async () => {
    const client = {
      readContract: vi.fn().mockResolvedValue([SAFE_ADAPTER, `0x${"99".repeat(20)}`]),
      getCode: vi.fn(),
      getStorageAt: vi.fn(),
      getBlockNumber: vi.fn(),
    };
    await expect(
      readLiveConfiguredAdapters(client, REGISTRY, { safe: SAFE_ADAPTER, df: { adapter: DF_ADAPTER, delegationManager: MANAGER } }),
    ).resolves.toEqual({ safe: SAFE_ADAPTER });
  });
});

describe("structural classification order", () => {
  it("rejects an account kind it does not serve instead of classifying it as DF", async () => {
    const client = {
      getBlockNumber: vi.fn().mockResolvedValue(10n),
      getCode: vi.fn().mockResolvedValue(`0xef0100${IMPLEMENTATION.slice(2)}`),
      getStorageAt: vi.fn(),
      readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
        if (functionName === "delegationAdapters") return [DF_ADAPTER];
        if (functionName === "admittedDeleGatorCodehashes") return true;
        throw new Error(`unexpected ${functionName}`);
      }),
    };
    await expect(
      readClassifiedAccountAdapter({
        publicClient: client,
        registry: REGISTRY,
        configured: { df: { adapter: DF_ADAPTER, delegationManager: MANAGER } },
        account: ACCOUNT,
        kind: "unknown" as AccountKind,
      }),
    ).rejects.toThrow();
  });

  it("does not trust masterCopy until Safe proxy runtime is admitted", async () => {
    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === "admittedSafeProxyCodehashes") return false;
      throw new Error(`must not read ${functionName}`);
    });
    const client = { readContract, getCode: vi.fn().mockResolvedValue(PROXY_CODE), getStorageAt: vi.fn(), getBlockNumber: vi.fn() };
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
    const client = { readContract, getCode: vi.fn().mockResolvedValue(PROXY_CODE), getStorageAt: vi.fn(), getBlockNumber: vi.fn() };
    await expect(accountMatchesSafeAdapter(client, ACCOUNT, SAFE_ADAPTER, 10n)).resolves.toBe(true);
    expect(readContract.mock.calls.map(([call]) => call.functionName)).toEqual([
      "admittedSafeProxyCodehashes",
      "masterCopy",
      "admittedSafeSingletons",
    ]);
  });

  it("does not read an ERC-1967 slot until the DF proxy runtime is admitted", async () => {
    const client = {
      readContract: vi.fn().mockResolvedValue(false),
      getCode: vi.fn().mockResolvedValue(PROXY_CODE),
      getStorageAt: vi.fn().mockRejectedValue(new Error("storage must not be read")),
      getBlockNumber: vi.fn(),
    };
    await expect(accountMatchesDfAdapter(client, ACCOUNT, DF_ADAPTER, 10n)).resolves.toBe(false);
    expect(client.getStorageAt).not.toHaveBeenCalled();
  });

  it("checks admitted proxy runtime before its implementation code hash", async () => {
    const readContract = vi.fn(async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "admittedDeleGatorProxyCodehashes") return args?.[0] === keccak256(PROXY_CODE);
      if (functionName === "admittedDeleGatorCodehashes") return args?.[0] === keccak256(IMPLEMENTATION_CODE);
      throw new Error(`unexpected ${functionName}`);
    });
    const getCode = vi.fn(async ({ address }: { address: Hex }) => (address === ACCOUNT ? PROXY_CODE : IMPLEMENTATION_CODE));
    const storage = `0x${"00".repeat(12)}${IMPLEMENTATION.slice(2)}` as Hex;
    const client = { readContract, getCode, getStorageAt: vi.fn().mockResolvedValue(storage), getBlockNumber: vi.fn() };
    await expect(accountMatchesDfAdapter(client, ACCOUNT, DF_ADAPTER, 10n)).resolves.toBe(true);
  });

  it("classifies an exact EIP-7702 designator without consulting proxy storage", async () => {
    const designator = `0xef0100${IMPLEMENTATION.slice(2)}` as Hex;
    const readContract = vi.fn(async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "admittedDeleGatorCodehashes") return args?.[0] === keccak256(designator);
      throw new Error(`unexpected ${functionName}`);
    });
    const getStorageAt = vi.fn().mockRejectedValue(new Error("storage must not be read"));
    const client = { readContract, getCode: vi.fn().mockResolvedValue(designator), getStorageAt, getBlockNumber: vi.fn() };
    await expect(accountMatchesDfAdapter(client, ACCOUNT, DF_ADAPTER, 10n)).resolves.toBe(true);
    expect(getStorageAt).not.toHaveBeenCalled();
  });

  it("propagates provider failures instead of classifying them as negative", async () => {
    const client = {
      readContract: vi.fn(),
      getCode: vi.fn().mockRejectedValue(new Error("rpc unavailable")),
      getStorageAt: vi.fn(),
      getBlockNumber: vi.fn(),
    };
    await expect(accountMatchesSafeAdapter(client, ACCOUNT, SAFE_ADAPTER, 10n)).rejects.toThrow("rpc unavailable");
  });
});
