import { keccak256 } from "viem";
import { describe, expect, it, vi } from "vitest";
import {
  accountMatchesSafeAdapter,
  classifyErc20AllowAccount,
  delegationAdapterOfKind,
  isEip7702DelegationCode,
  readClassifiedAccountAdapter,
  readLiveConfiguredAdapters,
  type AdapterPublicClient,
  type Erc20AllowAccountClass,
} from "../src/adapters";
import type { Hex } from "../src/types";

const REGISTRY = `0x${"11".repeat(20)}` as Hex;
const SAFE_ADAPTER = `0x${"22".repeat(20)}` as Hex;
const UNKNOWN_ADAPTER = `0x${"99".repeat(20)}` as Hex;
const ACCOUNT = `0x${"aa".repeat(20)}` as Hex;
const SINGLETON = `0x${"55".repeat(20)}` as Hex;
const PROXY_CODE = "0x60016002" as Hex;
const ERC20_ALLOW_ADAPTER = `0x${"33".repeat(20)}` as Hex;
/** A plain address: the account of a key, with no code. */
const CODELESS_ACCOUNT = `0x${"cc".repeat(20)}` as Hex;
/** An EIP-7702 delegation pointer: the 0xef0100 prefix, then the 20-byte delegate. */
const EIP7702_POINTER = `0xef0100${"44".repeat(20)}` as Hex;

/**
 * A fake chain whose registry lists `listed`, whose Safe adapter admits
 * {@link PROXY_CODE} under {@link SINGLETON}, and whose account answers `code`.
 */
function buildFakeAdapterChain(listed: readonly Hex[], code: Hex | undefined) {
  const readContract = vi.fn(async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
    if (functionName === "delegationAdapters") return listed;
    if (functionName === "admittedSafeProxyCodehashes") return args?.[0] === keccak256(PROXY_CODE);
    if (functionName === "masterCopy") return SINGLETON;
    if (functionName === "admittedSafeSingletons") return args?.[0] === SINGLETON;
    throw new Error(`unexpected ${functionName}`);
  });
  const client = {
    readContract,
    getCode: vi.fn().mockResolvedValue(code),
    getBlockNumber: vi.fn().mockResolvedValue(10n),
  } satisfies AdapterPublicClient;
  return client;
}

describe("live configured adapter intersection", () => {
  it("ignores unknown listed rows", async () => {
    const client = {
      readContract: vi.fn().mockResolvedValue([SAFE_ADAPTER, UNKNOWN_ADAPTER]),
      getCode: vi.fn(),
      getBlockNumber: vi.fn(),
    };
    await expect(readLiveConfiguredAdapters(client, REGISTRY, { safe: SAFE_ADAPTER })).resolves.toEqual({
      safe: SAFE_ADAPTER,
    });
  });

  it("drops a configured row the registry does not list", async () => {
    const client = {
      readContract: vi.fn().mockResolvedValue([UNKNOWN_ADAPTER]),
      getCode: vi.fn(),
      getBlockNumber: vi.fn(),
    };
    await expect(readLiveConfiguredAdapters(client, REGISTRY, { safe: SAFE_ADAPTER })).resolves.toEqual({});
  });

  /** The live rows hold each configured row that the registry lists, the ERC20Allow row included. */
  it("readLiveConfiguredAdapters returns both rows when the registry lists both", async () => {
    const client = buildFakeAdapterChain([SAFE_ADAPTER, ERC20_ALLOW_ADAPTER], undefined);
    await expect(
      readLiveConfiguredAdapters(client, REGISTRY, { safe: SAFE_ADAPTER, erc20_allow: ERC20_ALLOW_ADAPTER }),
    ).resolves.toEqual({
      safe: SAFE_ADAPTER,
      erc20_allow: ERC20_ALLOW_ADAPTER,
    });
  });

  /** Each account kind reads its own row of the adapter table. */
  it("delegationAdapterOfKind maps each kind to its row", () => {
    const adapters = { safe: SAFE_ADAPTER, erc20_allow: ERC20_ALLOW_ADAPTER };
    expect(delegationAdapterOfKind(adapters, "safe_module")).toBe(SAFE_ADAPTER);
    expect(delegationAdapterOfKind(adapters, "erc20_allow")).toBe(ERC20_ALLOW_ADAPTER);
  });
});

describe("EIP-7702 delegation code", () => {
  /** A pointer of 23 bytes with the 0xef0100 prefix is EIP-7702 delegation code. */
  it("isEip7702DelegationCode accepts exactly 23 bytes that start with 0xef0100", () => {
    expect(isEip7702DelegationCode(EIP7702_POINTER)).toBe(true);
  });

  /** Code that is short, has another prefix, is other runtime code, or is absent is not a pointer. */
  it("isEip7702DelegationCode refuses a short pointer, a wrong prefix and other code", () => {
    for (const code of ["0xef0100", `0xef0101${"44".repeat(20)}`, "0x6000", "0x", undefined] as const) {
      expect(isEip7702DelegationCode(code as Hex | undefined), String(code)).toBe(false);
    }
  });
});

describe("ERC20Allow classification", () => {
  /** With no configured ERC20Allow row, the leg is not live, and the classifier reads no code. */
  it("classifyErc20AllowAccount answers leg_not_live when no erc20_allow row is configured", async () => {
    const client = buildFakeAdapterChain([SAFE_ADAPTER, ERC20_ALLOW_ADAPTER], undefined);
    await expect(
      classifyErc20AllowAccount({
        publicClient: client,
        registry: REGISTRY,
        configured: { safe: SAFE_ADAPTER },
        account: ACCOUNT,
        at: 10n,
      }),
    ).resolves.toBe("leg_not_live");
    expect(client.getCode).not.toHaveBeenCalled();
  });

  /** A configured ERC20Allow row that the registry does not list leaves the leg not live. */
  it("classifyErc20AllowAccount answers leg_not_live when the registry does not list the row", async () => {
    const client = buildFakeAdapterChain([SAFE_ADAPTER], undefined);
    const configured = { safe: SAFE_ADAPTER, erc20_allow: ERC20_ALLOW_ADAPTER };
    await expect(
      classifyErc20AllowAccount({ publicClient: client, registry: REGISTRY, configured, account: ACCOUNT, at: 10n }),
    ).resolves.toBe("leg_not_live");
  });

  /** The code at the account gives its class: none, an EIP-7702 pointer, or other contract code. */
  it("classifyErc20AllowAccount answers no_code, eip7702_pointer and contract_code", async () => {
    const configured = { safe: SAFE_ADAPTER, erc20_allow: ERC20_ALLOW_ADAPTER };
    const classes: Erc20AllowAccountClass[] = [];
    for (const code of [undefined, EIP7702_POINTER, PROXY_CODE]) {
      const client = buildFakeAdapterChain([SAFE_ADAPTER, ERC20_ALLOW_ADAPTER], code);
      classes.push(
        await classifyErc20AllowAccount({
          publicClient: client,
          registry: REGISTRY,
          configured,
          account: ACCOUNT,
          at: 10n,
        }),
      );
    }
    expect(classes).toEqual(["no_code", "eip7702_pointer", "contract_code"]);
  });

  /** Pinned for contract reads, an empty registry answer is a node behind the block, while empty code is still a class. */
  it("classifyErc20AllowAccount asks an empty registry answer again and reads empty code once", async () => {
    vi.useFakeTimers();
    try {
      const client = buildFakeAdapterChain([SAFE_ADAPTER, ERC20_ALLOW_ADAPTER], undefined);
      client.readContract.mockImplementationOnce(async () => {
        throw Object.assign(new Error("returned no data"), { name: "ContractFunctionZeroDataError" });
      });
      const classifying = classifyErc20AllowAccount({
        publicClient: client,
        registry: REGISTRY,
        configured: { safe: SAFE_ADAPTER, erc20_allow: ERC20_ALLOW_ADAPTER },
        account: CODELESS_ACCOUNT,
        at: { block: 10n, deadline: Date.now() + 20_000, targetHasCode: true },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(classifying).resolves.toBe("no_code");
      expect(client.readContract).toHaveBeenCalledTimes(2);
      expect(client.getCode).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  /** An address with no code falls to the ERC20Allow row when the Safe row does not match it. */
  it("readClassifiedAccountAdapter puts an address with no code under the erc20_allow row", async () => {
    const client = buildFakeAdapterChain([SAFE_ADAPTER, ERC20_ALLOW_ADAPTER], undefined);
    const configured = { safe: SAFE_ADAPTER, erc20_allow: ERC20_ALLOW_ADAPTER };
    await expect(
      readClassifiedAccountAdapter({ publicClient: client, registry: REGISTRY, configured, account: CODELESS_ACCOUNT }),
    ).resolves.toBe(ERC20_ALLOW_ADAPTER);
  });

  /** The Safe row still comes first, so an admitted Safe stays under the Safe adapter. */
  it("readClassifiedAccountAdapter still puts an admitted Safe under the Safe row", async () => {
    const client = buildFakeAdapterChain([SAFE_ADAPTER, ERC20_ALLOW_ADAPTER], PROXY_CODE);
    const configured = { safe: SAFE_ADAPTER, erc20_allow: ERC20_ALLOW_ADAPTER };
    await expect(
      readClassifiedAccountAdapter({ publicClient: client, registry: REGISTRY, configured, account: ACCOUNT }),
    ).resolves.toBe(SAFE_ADAPTER);
  });
});

describe("structural classification order", () => {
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
