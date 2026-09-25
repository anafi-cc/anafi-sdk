import { bytesToHex, decodeFunctionData, getAddress, keccak256 } from "viem";
import { CONFIDENTIAL_CALL_REQUEST_INFO } from "../src/channel";
import { dslSealInfo, suite, type SealedEnvelope } from "../src/seal";
import { SAFE_ABI } from "../src/abi";
import { describe, expect, it, vi } from "vitest";
import { createAnafiClient, type AnafiPublicClient } from "../src/client";
import { predictSafeAddress } from "../src/safe";
import { dslCommitment } from "../src/dsl";
import { buildDelegation, delegationGrantHash, type DelegationWire } from "../src/grant";
import type { Hex } from "../src/types";
import { NotificationEmailNotVerifiedError } from "../src/notificationEmail";
import { openRequestAndSealReply } from "./channelHarness";

const SAFE = `0x${"aa".repeat(20)}` as Hex;
const EOA = `0x${"ee".repeat(20)}` as Hex;
const REGISTRY = `0x${"11".repeat(20)}` as Hex;
const DSL_REGISTRY = `0x${"12".repeat(20)}` as Hex;
const ENTRY_POINT = `0x${"13".repeat(20)}` as Hex;
const PAYMASTER = `0x${"14".repeat(20)}` as Hex;
const SAFE_ADAPTER = `0x${"21".repeat(20)}` as Hex;
const DF_ADAPTER = `0x${"22".repeat(20)}` as Hex;
const MANAGER = `0x${"23".repeat(20)}` as Hex;
const SINGLETON = `0x${"31".repeat(20)}` as Hex;
const SINGLETON_L2 = `0x${"34".repeat(20)}` as Hex;
const TO_L2_SETUP = `0x${"35".repeat(20)}` as Hex;
const PROXY_FACTORY = `0x${"32".repeat(20)}` as Hex;
const MULTI_SEND = `0x${"33".repeat(20)}` as Hex;
const SAFE_RUNTIME = "0x60016002" as Hex;
const YAML = "rules: {}";
const SALT = `0x${"44".repeat(32)}` as Hex;
const ENGINE_SIG = `0x${"55".repeat(65)}` as Hex;
const OWNER_SIG = `0x${"66".repeat(65)}` as Hex;
const ROOT_AUTHORITY = `0x${"ff".repeat(32)}` as Hex;
const SAFE_MODULE_SENTINEL = "0x0000000000000000000000000000000000000001" as Hex;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function routedFetch(routes: Record<string, unknown | ((body: Record<string, unknown>) => unknown)>): typeof fetch {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const route = Object.entries(routes).find(([suffix]) => url.endsWith(suffix));
    if (!route) throw new Error(`unrouted fetch ${url}`);
    const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    const answer = typeof route[1] === "function" ? (route[1] as (value: Record<string, unknown>) => unknown)(body) : route[1];
    return jsonResponse(answer);
  }) as unknown as typeof fetch;
}

function staged(adapter: Hex = SAFE_ADAPTER) {
  return {
    adapter,
    commitment: dslCommitment(SALT, YAML),
    engineSig: ENGINE_SIG,
    dslVersion: 1,
    attestationValidUntil: Math.floor(Date.now() / 1000) + 600,
  };
}

function safePublicClient(
  options: {
    moduleEnabled?: boolean;
    moduleError?: Error;
    deployed?: boolean;
    liveAdapters?: Hex[];
    engineEncKey?: Hex;
  } = {},
): AnafiPublicClient {
  const {
    moduleEnabled = true,
    moduleError,
    deployed = true,
    liveAdapters = [SAFE_ADAPTER, DF_ADAPTER],
    engineEncKey = `0x${"11".repeat(32)}` as Hex,
  } = options;
  return {
    readContract: vi.fn(async ({ address, functionName, args }) => {
      if (functionName === "delegationAdapters") return liveAdapters;
      if (functionName === "delegationManager") return MANAGER;
      if (functionName === "engineEncKey") return engineEncKey;
      if (functionName === "proxyCreationCode") return "0x60006000";
      if (functionName === "admittedSafeProxyCodehashes") return args?.[0] === keccak256(SAFE_RUNTIME);
      if (functionName === "masterCopy") return SINGLETON;
      if (functionName === "admittedSafeSingletons") return args?.[0] === SINGLETON;
      if (functionName === "getThreshold") return 1n;
      if (functionName === "isOwner") return true;
      if (functionName === "nonce") return 3n;
      if (functionName === "isModuleEnabled") {
        if (moduleError) throw moduleError;
        return moduleEnabled;
      }
      if (functionName === "getModulesPaginated") return [[SAFE_ADAPTER], "0x0000000000000000000000000000000000000001"];
      throw new Error(`unexpected read ${address}.${functionName}`);
    }),
    getCode: vi.fn(async () => (deployed ? SAFE_RUNTIME : undefined)),
    getStorageAt: vi.fn(),
    getBlockNumber: vi.fn().mockResolvedValue(10n),
    getLogs: vi.fn(),
  };
}

function makeClient(publicClient: AnafiPublicClient, fetchImpl: typeof fetch, wallet = { signTypedData: vi.fn().mockResolvedValue(OWNER_SIG), signMessage: vi.fn() }) {
  return {
    client: createAnafiClient({
      backendUrl: "http://backend",
      chainId: 31337,
      network: "anvil",
      siweDomain: "example.anafi.xyz",
      addresses: {
        anafiRegistry: REGISTRY,
        dslRegistry: DSL_REGISTRY,
        entryPoint: ENTRY_POINT,
        paymaster: PAYMASTER,
        safe: { singleton: SINGLETON, singletonL2: SINGLETON_L2, toL2Setup: TO_L2_SETUP, proxyFactory: PROXY_FACTORY, multiSend: MULTI_SEND },
      },
      delegationAdapters: { safe: SAFE_ADAPTER, df: { adapter: DF_ADAPTER, delegationManager: MANAGER } },
      publicClient,
      walletClient: wallet,
      fetchImpl,
    }),
    wallet,
  };
}

describe("Safe sponsored orchestration", () => {
  it("rejects a wrong-adapter stage echo before requesting an owner signature", async () => {
    const fetchImpl = routedFetch({ "/dsl/commit/stage": staged(DF_ADAPTER) });
    const { client, wallet } = makeClient(safePublicClient(), fetchImpl);
    await expect(client.commitDslFromSafe({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: YAML, salt: SALT })).rejects.toThrow(/echoed adapter/);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  it("does not report committed when the relayed Safe execution failed internally", async () => {
    const fetchImpl = routedFetch({
      "/dsl/commit/stage": staged(),
      "/safe/sponsor_exec": { txHash: "0xdead", success: false },
    });
    const { client } = makeClient(safePublicClient(), fetchImpl);
    await expect(client.commitDslFromSafe({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: YAML, salt: SALT })).resolves.toEqual({
      txHash: "0xdead",
      kind: "inner_reverted",
      warnings: [],
    });
  });

  it("propagates a module-state RPC failure rather than treating it as disabled", async () => {
    const fetchImpl = routedFetch({});
    const { client, wallet } = makeClient(safePublicClient({ moduleError: new Error("rpc unavailable") }), fetchImpl);
    await expect(client.commitDslFromSafe({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: YAML, salt: SALT })).rejects.toThrow("rpc unavailable");
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  it("uses one plain Safe call for standalone enable and disable", async () => {
    const fetchImpl = routedFetch({ "/safe/sponsor_exec": { txHash: "0xabc", success: true } });
    const { client } = makeClient(safePublicClient({ moduleEnabled: false }), fetchImpl);
    await expect(client.enableSafeModule({ safe: SAFE, adapter: SAFE_ADAPTER })).resolves.toEqual({ txHash: "0xabc", success: true });
    await expect(client.disableSafeModule({ safe: SAFE, adapter: SAFE_ADAPTER })).resolves.toEqual({ txHash: "0xabc", success: true });
    const bodies = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.map(([, init]) => JSON.parse(init.body as string));
    expect(bodies).toHaveLength(2);
  });

  // A Safe answering `getModulesPaginated` over `modules` as a real one does: `start` is
  // exclusive and must be the sentinel or an enabled module (GS105). While modules remain,
  // `next` is the first one the page left out on 1.3.0, and the page's last one from 1.4.1 on.
  function pagedModulesPublicClient(modules: Hex[], release: "1.3.0" | "1.4.1+"): AnafiPublicClient {
    const base = safePublicClient();
    const readContract = vi.fn(async (request: Parameters<AnafiPublicClient["readContract"]>[0]) => {
      if (request.functionName !== "getModulesPaginated") return base.readContract(request);
      const [start, pageSize] = request.args as [Hex, bigint];
      const from = start === SAFE_MODULE_SENTINEL ? 0 : modules.indexOf(start) + 1;
      if (from === 0 && start !== SAFE_MODULE_SENTINEL) throw new Error("GS105");
      const page = modules.slice(from, from + Number(pageSize));
      const remaining = from + Number(pageSize) < modules.length;
      const next = !remaining ? SAFE_MODULE_SENTINEL : release === "1.3.0" ? modules[from + Number(pageSize)] : page[page.length - 1];
      return [page, next];
    });
    return { ...base, readContract: readContract as unknown as AnafiPublicClient["readContract"] };
  }

  // Sixty modules, the adapter first on the second 50-module page: the one a walk resuming at
  // 1.3.0's `next` would skip.
  const PAGED_MODULES = Array.from({ length: 60 }, (_, index) =>
    index === 50 ? SAFE_ADAPTER : getAddress(`0x${"b0".repeat(18)}${index.toString(16).padStart(4, "0")}`),
  );

  function disabledPredecessor(fetchImpl: typeof fetch): Hex {
    const [[, init]] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const exec = decodeFunctionData({ abi: SAFE_ABI, data: JSON.parse(init.body as string).execTransactionCalldata });
    const disable = decodeFunctionData({ abi: SAFE_ABI, data: exec.args[2] as Hex });
    expect(disable.functionName).toBe("disableModule");
    expect(disable.args[1]).toBe(SAFE_ADAPTER);
    return disable.args[0] as Hex;
  }

  it.each(["1.3.0", "1.4.1+"] as const)("disables an adapter on the second module page of a %s Safe", async (release) => {
    const fetchImpl = routedFetch({ "/safe/sponsor_exec": { txHash: "0xabc", success: true } });
    const { client } = makeClient(pagedModulesPublicClient(PAGED_MODULES, release), fetchImpl);
    await expect(client.disableSafeModule({ safe: SAFE, adapter: SAFE_ADAPTER })).resolves.toEqual({ txHash: "0xabc", success: true });
    expect(disabledPredecessor(fetchImpl)).toBe(PAGED_MODULES[49]);
  });

  it("rejects a delisted Safe adapter before requesting an owner signature", async () => {
    const { client, wallet } = makeClient(safePublicClient({ liveAdapters: [DF_ADAPTER] }), routedFetch({}));

    await expect(client.disableSafeModule({ safe: SAFE, adapter: SAFE_ADAPTER })).rejects.toThrow(
      /deployment will not pay for the revoke.*Safe itself.*wallet UI/,
    );
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  it("predicts the Safe of the configured release, its L2 pair included", async () => {
    const { client } = makeClient(safePublicClient(), routedFetch({}));
    const release = { proxyFactory: PROXY_FACTORY, singleton: SINGLETON, singletonL2: SINGLETON_L2, toL2Setup: TO_L2_SETUP };
    const predicted = await client.predictSafe(EOA);
    expect(predicted).toBe(predictSafeAddress({ ...release, proxyCreationCode: "0x60006000", owner: EOA }));
    expect(predicted).not.toBe(predictSafeAddress({ ...release, singletonL2: SINGLETON, proxyCreationCode: "0x60006000", owner: EOA }));
  });

  it("rejects a provisioning response for another account", async () => {
    const publicClient = safePublicClient({ deployed: false });
    const provisionedElsewhere = `0x${"99".repeat(20)}` as Hex;
    const fetchImpl = routedFetch({ "/api/wallets/provision": { aa: provisionedElsewhere, accountKind: "safe_module", kind: "deployed" } });
    const { client, wallet } = makeClient(publicClient, fetchImpl);
    const predicted = await client.predictSafe(EOA);
    await expect(client.armSafe({ safe: predicted, eoa: EOA, adapter: SAFE_ADAPTER, yaml: YAML, salt: SALT })).rejects.toThrow(/provisioning returned/);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });
});

describe("DF sponsored orchestration", () => {
  it("rejects a delisted DF adapter before requesting an account signature", async () => {
    const delegation = {
      ...buildDelegation({ delegate: DF_ADAPTER, delegator: SAFE, authority: ROOT_AUTHORITY, salt: 1n }),
      signature: OWNER_SIG,
    };
    const { client, wallet } = makeClient(safePublicClient({ liveAdapters: [SAFE_ADAPTER] }), routedFetch({}));

    await expect(client.revokeGrant({ aa: SAFE, delegation })).rejects.toThrow(
      /deployment will not pay for the revoke.*disableDelegation.*canonical DelegationManager.*account itself/,
    );
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });
});

describe("DF grant read-back", () => {
  function activeGrantPublicClient(grant: DelegationWire, hash: Hex): AnafiPublicClient {
    return {
      readContract: vi.fn(async ({ address, functionName }) => {
        if (functionName === "delegationManager") return MANAGER;
        if (functionName === "latestActivatedGrantHash") return hash;
        if (functionName === "latestActivatedGrantBlock") return 7n;
        if (functionName === "disabledDelegations") return false;
        throw new Error(`unexpected read ${address}.${functionName}`);
      }),
      getCode: vi.fn(),
      getStorageAt: vi.fn(),
      getBlockNumber: vi.fn().mockResolvedValue(10n),
      getLogs: vi.fn().mockResolvedValue([{ args: { delegator: SAFE, delegationGrantHash: hash, delegation: grant } }]),
    };
  }

  it("reconstructs the exact adapter activation at one snapshot block", async () => {
    const grant = { ...buildDelegation({ delegate: DF_ADAPTER, delegator: SAFE, authority: ROOT_AUTHORITY, salt: 1n }), signature: OWNER_SIG };
    const hash = delegationGrantHash(grant);
    const publicClient = activeGrantPublicClient(grant, hash);
    const { client } = makeClient(publicClient, routedFetch({}));
    await expect(client.readActiveGrant(SAFE, DF_ADAPTER)).resolves.toEqual(grant);
    expect(publicClient.getLogs).toHaveBeenCalledWith(expect.objectContaining({ address: DF_ADAPTER, fromBlock: 7n, toBlock: 7n }));
    const blockReads = (publicClient.readContract as ReturnType<typeof vi.fn>).mock.calls.map(([args]) => args.blockNumber);
    expect(blockReads.every((block) => block === 10n)).toBe(true);
  });

  it("throws on a contradictory hash with no matching activation log", async () => {
    const grant = { ...buildDelegation({ delegate: DF_ADAPTER, delegator: SAFE, authority: ROOT_AUTHORITY, salt: 1n }), signature: OWNER_SIG };
    const hash = delegationGrantHash(grant);
    const publicClient = activeGrantPublicClient(grant, hash);
    publicClient.getLogs = vi.fn().mockResolvedValue([]);
    const { client } = makeClient(publicClient, routedFetch({}));
    await expect(client.readActiveGrant(SAFE, DF_ADAPTER)).rejects.toThrow(/exactly one activation log/);
  });
});

describe("recover request binding", () => {
  it("seals the requested wallet inside the recover frame", async () => {
    const engineKeyPair = await suite.kem.generateKeyPair();
    const engineEncKey = bytesToHex(
      new Uint8Array(await suite.kem.serializePublicKey(engineKeyPair.publicKey)),
    );
    let openedRequest: Record<string, unknown> | undefined;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        sealed: { kem_pk: number[]; ct: number[] };
      };
      const recipientContext = await suite.createRecipientContext({
        recipientKey: engineKeyPair.privateKey,
        enc: new Uint8Array(body.sealed.kem_pk),
        info: CONFIDENTIAL_CALL_REQUEST_INFO,
      });
      const requestBytes = await recipientContext.open(new Uint8Array(body.sealed.ct));
      openedRequest = JSON.parse(new TextDecoder().decode(requestBytes)) as Record<string, unknown>;
      throw new Error("request captured");
    }) as unknown as typeof fetch;
    const { client, wallet } = makeClient(
      safePublicClient({ engineEncKey }),
      fetchImpl,
    );
    wallet.signMessage.mockResolvedValue(OWNER_SIG);

    await expect(client.recover({ aa: SAFE, eoa: EOA })).rejects.toThrow(
      "request captured",
    );
    expect(openedRequest).toMatchObject({ aa: SAFE, signature: OWNER_SIG });
  });
});

describe("sealed staging refusals", () => {
  async function clientRefusedWith(reason?: string) {
    const keyPair = await suite.kem.generateKeyPair();
    const enginePublicKey = bytesToHex(new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey))) as Hex;
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/dsl/commit/stage")) throw new Error(`unrouted fetch ${url}`);
      const body = JSON.parse(String(init?.body)) as { sealed: SealedEnvelope };
      const refusal = { message: "the document names an email this wallet has not verified", ...(reason === undefined ? {} : { reason }) };
      const exchange = await openRequestAndSealReply(
        keyPair.privateKey,
        body.sealed,
        dslSealInfo("anvil", SAFE),
        new TextEncoder().encode(JSON.stringify(refusal)),
      );
      return jsonResponse({ error: "invalid_dsl", sealed_error: exchange.response }, 422);
    }) as unknown as typeof fetch;
    return makeClient(safePublicClient({ engineEncKey: enginePublicKey }), fetchImpl).client;
  }

  it("throws the exported email-verification error for the typed refusal reason", async () => {
    const client = await clientRefusedWith("notification_email_not_verified");
    const error = await client
      .commitDslFromSafe({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: YAML, salt: SALT })
      .then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(NotificationEmailNotVerifiedError);
    expect((error as Error).message).toContain("the document names an email this wallet has not verified");
  });

  it("leaves every untyped staging refusal on the existing plain-Error path", async () => {
    const client = await clientRefusedWith();
    const error = await client
      .commitDslFromSafe({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: YAML, salt: SALT })
      .then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NotificationEmailNotVerifiedError);
    expect((error as Error).message).toContain("the document names an email this wallet has not verified");
  });
});
