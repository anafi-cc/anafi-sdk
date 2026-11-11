import {
  bytesToHex,
  createPublicClient,
  custom,
  decodeFunctionData,
  getAddress,
  hexToBigInt,
  hexToNumber,
  InvalidInputRpcError,
  keccak256,
  size,
  slice,
  toEventSelector,
} from "viem";
import { CONFIDENTIAL_CALL_REQUEST_INFO } from "../src/channel";
import { dslSealInfo, suite, type SealedEnvelope } from "../src/seal";
import { SAFE_ABI, SAFE_PROXY_FACTORY_ABI } from "../src/abi";
import { describe, expect, it, vi } from "vitest";
import { createAnafiClient, type AnafiClient, type AnafiPublicClient } from "../src/client";
import {
  buildSafeEnableModuleLeg,
  predictSafeAddress,
  SAFE_OPERATION_CALL,
  safeSaltNonce,
  safeSetupInitializer,
} from "../src/safe";
import { dslCommitment, dslStagePayload, DslStaleParentError } from "../src/dsl";
import type { Hex } from "../src/types";
import { NotificationEmailNotVerifiedError } from "../src/notificationEmail";
import { BackendRequestError, DslStageRefusedError } from "../src/backendErrors";
import { openRequestAndSealReply } from "./channelHarness";
import { privateKeyToAccount, sign } from "viem/accounts";
import { recoverResponseDigest, type RecoveredUserState } from "../src/recover";
import vectors from "./vectors.json";

const SAFE = `0x${"aa".repeat(20)}` as Hex;
const EOA = `0x${"ee".repeat(20)}` as Hex;
const REGISTRY = `0x${"11".repeat(20)}` as Hex;
const DSL_REGISTRY = `0x${"12".repeat(20)}` as Hex;
const SAFE_ADAPTER = `0x${"21".repeat(20)}` as Hex;
const OTHER_ADAPTER = `0x${"22".repeat(20)}` as Hex;
const SINGLETON = `0x${"31".repeat(20)}` as Hex;
const SINGLETON_L2 = `0x${"34".repeat(20)}` as Hex;
const TO_L2_SETUP = `0x${"35".repeat(20)}` as Hex;
const PROXY_FACTORY = `0x${"32".repeat(20)}` as Hex;
const MULTI_SEND = `0x${"33".repeat(20)}` as Hex;
const SAFE_RUNTIME = "0x60016002" as Hex;
const EMPTY_RULES_YAML = "rules: {}";
const SALT = `0x${"44".repeat(32)}` as Hex;
const ENGINE_SIG = `0x${"55".repeat(65)}` as Hex;
const OWNER_SIG = `0x${"66".repeat(65)}` as Hex;
const SAFE_MODULE_SENTINEL = "0x0000000000000000000000000000000000000001" as Hex;
const OWNER_TX_HASH = `0x${"77".repeat(32)}` as Hex;
/** The block of every receipt the fake chains return, below their tip of 10. */
const RECEIPT_BLOCK = 9n;
/** The Safe that the fake factory's creation code predicts for {@link EOA}. */
const PREDICTED_SAFE = predictSafeAddress({
  proxyFactory: PROXY_FACTORY,
  singleton: SINGLETON,
  singletonL2: SINGLETON_L2,
  toL2Setup: TO_L2_SETUP,
  proxyCreationCode: "0x60006000",
  owner: EOA,
});
/** The topic of Safe's `ExecutionFailure(bytes32 txHash, uint256 payment)`. */
const SAFE_EXECUTION_FAILURE_TOPIC = toEventSelector("ExecutionFailure(bytes32,uint256)");
/** What the sponsorship read answers when a test names no answer: fees off, so the backend pays for every owner operation. */
const FEES_OFF_SPONSORSHIP = { feesOn: false, sponsored: false };
/** The sponsorship read of an account with no sponsor while fees are on. */
const UNSPONSORED_WITH_FEES_ON = { "/sponsorship": { feesOn: true, sponsored: false } };

/** Holds one async test dependency until the scenario explicitly releases it. */
function buildPromiseBarrier<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function makeSpyRoutedFetch(
  routes: Record<string, unknown | ((body: Record<string, unknown>) => unknown)>,
): typeof fetch {
  const answers: Record<string, unknown | ((body: Record<string, unknown>) => unknown)> = {
    "/sponsorship": FEES_OFF_SPONSORSHIP,
    ...routes,
  };
  return vi.fn(async (url: string, init?: RequestInit) => {
    const route = Object.entries(answers).find(([suffix]) => url.endsWith(suffix));
    if (!route) throw new Error(`unrouted fetch ${url}`);
    const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    const answer =
      typeof route[1] === "function" ? (route[1] as (value: Record<string, unknown>) => unknown)(body) : route[1];
    return jsonResponse(answer);
  }) as unknown as typeof fetch;
}

/** The bodies of the POSTs that `fetchImpl` received, in order. The GET reads carry none. */
function postedBodies(fetchImpl: typeof fetch): Record<string, unknown>[] {
  return (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === "POST")
    .map(([, init]) => JSON.parse((init as RequestInit).body as string) as Record<string, unknown>);
}

function makeStagedDslReply(adapter: Hex = SAFE_ADAPTER) {
  return {
    adapter,
    commitment: dslCommitment(SALT, EMPTY_RULES_YAML),
    engineSig: ENGINE_SIG,
    dslVersion: 1,
    attestationValidUntil: Math.floor(Date.now() / 1000) + 600,
  };
}

/** What a test may change about the chain that {@link buildFakeSafePublicClient} answers for. */
interface FakeSafeChainOptions {
  moduleEnabled?: boolean;
  moduleError?: Error;
  deployed?: boolean;
  liveAdapters?: Hex[];
  engineEncKey?: Hex;
  ownerBalanceWei?: bigint;
  /** What `getThreshold` answers; 1 by default. */
  threshold?: bigint;
  /** What `isOwner(eoa)` answers; true by default. */
  isOwner?: boolean;
  /** The registry's `engineSigKey`, the address a recover reply must be signed by. */
  engineSigKey?: Hex;
}

function buildFakeSafePublicClient(options: FakeSafeChainOptions = {}): AnafiPublicClient {
  const {
    moduleEnabled = true,
    moduleError,
    deployed = true,
    liveAdapters = [SAFE_ADAPTER, OTHER_ADAPTER],
    engineEncKey = `0x${"11".repeat(32)}` as Hex,
    ownerBalanceWei = 10n ** 18n,
    threshold = 1n,
    isOwner = true,
    engineSigKey = `0x${"13".repeat(20)}` as Hex,
  } = options;
  return {
    readContract: vi.fn(async ({ address, functionName, args }) => {
      if (functionName === "delegationAdapters") return liveAdapters;
      if (functionName === "engineEncKey") return engineEncKey;
      if (functionName === "engineSigKey") return engineSigKey;
      if (functionName === "proxyCreationCode") return "0x60006000";
      if (functionName === "admittedSafeProxyCodehashes") return args?.[0] === keccak256(SAFE_RUNTIME);
      if (functionName === "masterCopy") return SINGLETON;
      if (functionName === "admittedSafeSingletons") return args?.[0] === SINGLETON;
      if (functionName === "getThreshold") return threshold;
      if (functionName === "isOwner") return isOwner;
      if (functionName === "nonce") return 3n;
      if (functionName === "isModuleEnabled") {
        if (moduleError) throw moduleError;
        return moduleEnabled;
      }
      if (functionName === "getModulesPaginated") return [[SAFE_ADAPTER], "0x0000000000000000000000000000000000000001"];
      throw new Error(`unexpected read ${address}.${functionName}`);
    }),
    getCode: vi.fn(async () => (deployed ? SAFE_RUNTIME : undefined)),
    getBlockNumber: vi.fn().mockResolvedValue(10n),
    getBalance: vi.fn().mockResolvedValue(ownerBalanceWei),
    waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", blockNumber: RECEIPT_BLOCK }),
  };
}

/** A Safe public client whose receipt of each owner-sent transaction has `receiptStatus` and `receiptLogs`. */
function buildOwnerSentPublicClient(
  options: FakeSafeChainOptions & {
    receiptStatus?: "success" | "reverted";
    receiptLogs?: { address: Hex; topics: Hex[] }[];
  } = {},
): AnafiPublicClient {
  return {
    ...buildFakeSafePublicClient(options),
    waitForTransactionReceipt: vi.fn().mockResolvedValue({
      status: options.receiptStatus ?? "success",
      logs: options.receiptLogs ?? [],
      blockNumber: RECEIPT_BLOCK,
    }),
  };
}

function makeClient(
  publicClient: AnafiPublicClient,
  fetchImpl: typeof fetch,
  wallet = {
    signTypedData: vi.fn().mockResolvedValue(OWNER_SIG),
    signMessage: vi.fn(),
    sendTransaction: vi.fn().mockResolvedValue(OWNER_TX_HASH),
  },
) {
  return {
    client: createAnafiClient({
      backendUrl: "http://backend",
      chainId: 31337,
      network: "anvil",
      siweDomain: "example.anafi.xyz",
      addresses: {
        anafiRegistry: REGISTRY,
        dslRegistry: DSL_REGISTRY,
        safe: {
          singleton: SINGLETON,
          singletonL2: SINGLETON_L2,
          toL2Setup: TO_L2_SETUP,
          proxyFactory: PROXY_FACTORY,
          multiSend: MULTI_SEND,
        },
      },
      delegationAdapters: { safe: SAFE_ADAPTER },
      publicClient,
      walletClient: wallet,
      fetchImpl,
    }),
    wallet,
  };
}

describe("Safe sponsored orchestration", () => {
  it("rejects a wrong-adapter stage echo before requesting an owner signature", async () => {
    const fetchImpl = makeSpyRoutedFetch({ "/dsl/commit/stage": makeStagedDslReply(OTHER_ADAPTER) });
    const { client, wallet } = makeClient(buildFakeSafePublicClient(), fetchImpl);
    await expect(
      client.commitDslFromSafe({
        safe: SAFE,
        eoa: EOA,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
      }),
    ).rejects.toThrow(/echoed adapter/);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  it("rejects a stage echo with another commitment before any owner signature or transaction", async () => {
    const otherDocumentCommitment = `0x${"99".repeat(32)}` as Hex;
    const fetchImpl = makeSpyRoutedFetch({
      "/dsl/commit/stage": { ...makeStagedDslReply(), commitment: otherDocumentCommitment },
      "/safe/sponsor_exec": { txHash: "0xabc", success: true },
    });
    const { client, wallet } = makeClient(buildFakeSafePublicClient(), fetchImpl);
    const params = { safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null };
    await expect(client.stageDsl({ ...params, write: "update" })).rejects.toThrow(/commitment mismatch/);
    await expect(client.commitDslFromSafe(params)).rejects.toThrow(/commitment mismatch/);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalledWith(expect.stringMatching(/\/safe\/sponsor_exec$/), expect.anything());
  });

  it("does not report committed when the relayed Safe execution failed internally", async () => {
    const fetchImpl = makeSpyRoutedFetch({
      "/dsl/commit/stage": makeStagedDslReply(),
      "/safe/sponsor_exec": { txHash: "0xdead", success: false },
    });
    const { client } = makeClient(buildFakeSafePublicClient(), fetchImpl);
    await expect(
      client.commitDslFromSafe({
        safe: SAFE,
        eoa: EOA,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
      }),
    ).resolves.toEqual({
      txHash: "0xdead",
      kind: "inner_reverted",
      confirmedBlock: RECEIPT_BLOCK,
    });
  });

  it("propagates a module-state RPC failure rather than treating it as disabled", async () => {
    const fetchImpl = makeSpyRoutedFetch({});
    const { client, wallet } = makeClient(
      buildFakeSafePublicClient({ moduleError: new Error("rpc unavailable") }),
      fetchImpl,
    );
    await expect(
      client.commitDslFromSafe({
        safe: SAFE,
        eoa: EOA,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
      }),
    ).rejects.toThrow("rpc unavailable");
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  it("sends standalone enable and disable as one plain Safe call each, on the Safe's own module list", async () => {
    const fetchImpl = makeSpyRoutedFetch({ "/safe/sponsor_exec": { txHash: "0xabc", success: true } });
    const { client } = makeClient(buildFakeSafePublicClient({ moduleEnabled: false }), fetchImpl);
    await expect(client.enableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).resolves.toEqual({
      txHash: "0xabc",
      success: true,
      confirmedBlock: RECEIPT_BLOCK,
    });
    await expect(client.disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).resolves.toEqual({
      txHash: "0xabc",
      success: true,
      confirmedBlock: RECEIPT_BLOCK,
    });
    const [enableExec, disableExec] = postedBodies(fetchImpl).map(
      (body) => decodeFunctionData({ abi: SAFE_ABI, data: body.execTransactionCalldata as Hex }).args,
    );
    // execTransaction(to, value, data, operation, ...): a call from the Safe to itself, with no value.
    expect(enableExec.slice(0, 4)).toEqual([getAddress(SAFE), 0n, expect.any(String), SAFE_OPERATION_CALL]);
    expect(decodeFunctionData({ abi: SAFE_ABI, data: enableExec[2] as Hex })).toEqual({
      functionName: "enableModule",
      args: [getAddress(SAFE_ADAPTER)],
    });
    expect(disableExec.slice(0, 4)).toEqual([getAddress(SAFE), 0n, expect.any(String), SAFE_OPERATION_CALL]);
    // The adapter heads the Safe's module list, so its predecessor is the list's sentinel.
    expect(decodeFunctionData({ abi: SAFE_ABI, data: disableExec[2] as Hex })).toEqual({
      functionName: "disableModule",
      args: [SAFE_MODULE_SENTINEL, getAddress(SAFE_ADAPTER)],
    });
  });

  /** Safes this client may not sign for: one that needs a second owner, and one the connected key does not own. */
  const SAFE_OWNER_AUTHORITY_FAILURES = [
    { safeShape: "a Safe with threshold 2", chain: { threshold: 2n }, refusal: /threshold 2/ },
    { safeShape: "a Safe the EOA does not own", chain: { isOwner: false }, refusal: /is not an owner of Safe/ },
  ];
  /** Every client operation that ends in an owner-authorized Safe transaction. */
  const SAFE_OWNER_OPERATIONS = {
    stageDsl: (client: AnafiClient) =>
      client.stageDsl({
        safe: SAFE,
        eoa: EOA,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
        write: "update",
      }),
    enableSafeModule: (client: AnafiClient) => client.enableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER }),
    disableSafeModule: (client: AnafiClient) =>
      client.disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER }),
    executeSafeOwnerCalls: (client: AnafiClient) =>
      client.executeSafeOwnerCalls({ safe: SAFE, eoa: EOA, legs: [buildSafeEnableModuleLeg(SAFE, SAFE_ADAPTER)] }),
  };

  describe.each(SAFE_OWNER_AUTHORITY_FAILURES)("for $safeShape", ({ chain, refusal }) => {
    it.each(Object.keys(SAFE_OWNER_OPERATIONS) as (keyof typeof SAFE_OWNER_OPERATIONS)[])(
      "refuses %s before any signature, relay request or owner transaction",
      async (operation) => {
        const fetchImpl = makeSpyRoutedFetch({
          "/dsl/commit/stage": makeStagedDslReply(),
          "/safe/sponsor_exec": { txHash: "0xabc", success: true },
        });
        const { client, wallet } = makeClient(buildFakeSafePublicClient(chain), fetchImpl);
        await expect(SAFE_OWNER_OPERATIONS[operation](client)).rejects.toThrow(refusal);
        expect(wallet.signTypedData).not.toHaveBeenCalled();
        expect(wallet.sendTransaction).not.toHaveBeenCalled();
        expect(postedBodies(fetchImpl)).toEqual([]);
      },
    );
  });

  // A Safe answering `getModulesPaginated` over `modules` as a real one does: `start` is
  // exclusive and must be the sentinel or an enabled module (GS105). While modules remain,
  // `next` is the first one the page left out on 1.3.0, and the page's last one from 1.4.1 on.
  function buildFakePagedModulesPublicClient(modules: Hex[], release: "1.3.0" | "1.4.1+"): AnafiPublicClient {
    const base = buildFakeSafePublicClient();
    const readContract = vi.fn(async (request: Parameters<AnafiPublicClient["readContract"]>[0]) => {
      if (request.functionName !== "getModulesPaginated") return base.readContract(request);
      const [start, pageSize] = request.args as [Hex, bigint];
      const from = start === SAFE_MODULE_SENTINEL ? 0 : modules.indexOf(start) + 1;
      if (from === 0 && start !== SAFE_MODULE_SENTINEL) throw new Error("GS105");
      const page = modules.slice(from, from + Number(pageSize));
      const remaining = from + Number(pageSize) < modules.length;
      const next = !remaining
        ? SAFE_MODULE_SENTINEL
        : release === "1.3.0"
          ? modules[from + Number(pageSize)]
          : page[page.length - 1];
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
    const [relayed] = postedBodies(fetchImpl);
    const exec = decodeFunctionData({ abi: SAFE_ABI, data: relayed.execTransactionCalldata as Hex });
    const disable = decodeFunctionData({ abi: SAFE_ABI, data: exec.args[2] as Hex });
    expect(disable.functionName).toBe("disableModule");
    expect(disable.args[1]).toBe(SAFE_ADAPTER);
    return disable.args[0] as Hex;
  }

  it.each(["1.3.0", "1.4.1+"] as const)(
    "disables an adapter on the second module page of a %s Safe",
    async (release) => {
      const fetchImpl = makeSpyRoutedFetch({ "/safe/sponsor_exec": { txHash: "0xabc", success: true } });
      const { client } = makeClient(buildFakePagedModulesPublicClient(PAGED_MODULES, release), fetchImpl);
      await expect(client.disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).resolves.toEqual({
        txHash: "0xabc",
        success: true,
        confirmedBlock: RECEIPT_BLOCK,
      });
      expect(disabledPredecessor(fetchImpl)).toBe(PAGED_MODULES[49]);
    },
  );

  it("rejects a delisted Safe adapter before requesting an owner signature", async () => {
    const { client, wallet } = makeClient(
      buildFakeSafePublicClient({ liveAdapters: [OTHER_ADAPTER] }),
      makeSpyRoutedFetch({}),
    );

    await expect(client.disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).rejects.toThrow(
      /deployment will not pay for the revoke.*Safe itself.*wallet UI/,
    );
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  it("predicts the Safe of the configured release, its L2 pair included", async () => {
    const { client } = makeClient(buildFakeSafePublicClient(), makeSpyRoutedFetch({}));
    const release = {
      proxyFactory: PROXY_FACTORY,
      singleton: SINGLETON,
      singletonL2: SINGLETON_L2,
      toL2Setup: TO_L2_SETUP,
    };
    const predicted = await client.predictSafe(EOA);
    expect(predicted).toBe(predictSafeAddress({ ...release, proxyCreationCode: "0x60006000", owner: EOA }));
    expect(predicted).not.toBe(
      predictSafeAddress({ ...release, singletonL2: SINGLETON, proxyCreationCode: "0x60006000", owner: EOA }),
    );
  });

  it("rejects a provisioning response for another account", async () => {
    const publicClient = buildFakeSafePublicClient({ deployed: false });
    const provisionedElsewhere = `0x${"99".repeat(20)}` as Hex;
    const fetchImpl = makeSpyRoutedFetch({
      "/api/wallets/provision": { aa: provisionedElsewhere, accountKind: "safe_module", kind: "deployed" },
    });
    const { client, wallet } = makeClient(publicClient, fetchImpl);
    const predicted = await client.predictSafe(EOA);
    await expect(
      client.armSafe({
        safe: predicted,
        eoa: EOA,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
      }),
    ).rejects.toThrow(/provisioning returned/);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  /**
   * A receipt wait held until `release`, logging into `events` when it is asked
   * and when it returns, so a test can pin that a write resolved after it.
   */
  function buildHeldReceiptWait() {
    const receipt = buildPromiseBarrier<void>();
    const events: string[] = [];
    const waitForTransactionReceipt = vi.fn(async ({ hash }: { hash: Hex }) => {
      events.push(`receipt of ${hash} asked`);
      await receipt.promise;
      events.push("receipt returned");
      return { status: "success", blockNumber: RECEIPT_BLOCK };
    });
    return { waitForTransactionReceipt, events, release: () => receipt.release() };
  }

  it("resolves a relayed Safe write only after this client's RPC returns its receipt", async () => {
    const held = buildHeldReceiptWait();
    const publicClient = {
      ...buildFakeSafePublicClient({ moduleEnabled: false }),
      waitForTransactionReceipt: held.waitForTransactionReceipt,
    };
    const { client } = makeClient(
      publicClient,
      makeSpyRoutedFetch({ "/safe/sponsor_exec": { txHash: "0xabc", success: true } }),
    );
    const enabling = client.enableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER }).then((result) => {
      held.events.push("write resolved");
      return result;
    });

    await vi.waitFor(() => expect(held.waitForTransactionReceipt).toHaveBeenCalled());
    held.release();
    await expect(enabling).resolves.toEqual({ txHash: "0xabc", success: true, confirmedBlock: RECEIPT_BLOCK });
    expect(held.events).toEqual(["receipt of 0xabc asked", "receipt returned", "write resolved"]);
  });

  it("keeps the relay's outcome, with no confirmed block, when this client's RPC never returns the receipt", async () => {
    const publicClient = {
      ...buildFakeSafePublicClient(),
      waitForTransactionReceipt: vi.fn().mockRejectedValue(new Error("receipt wait timed out")),
    };
    const fetchImpl = makeSpyRoutedFetch({
      "/dsl/commit/stage": makeStagedDslReply(),
      "/safe/sponsor_exec": { txHash: "0xdead", success: true },
    });
    const { client } = makeClient(publicClient, fetchImpl);
    // Silences the expected warning; the contract is the resolved outcome below.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      client.commitDslFromSafe({
        safe: SAFE,
        eoa: EOA,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
      }),
    ).resolves.toEqual({
      txHash: "0xdead",
      kind: "committed",
      confirmedBlock: null,
    });
    warn.mockRestore();
  });

  it("resolves a deployment only after this client's RPC returns its receipt, and waits for no Safe that already existed", async () => {
    const deployHash = `0x${"d0".repeat(32)}` as Hex;
    const held = buildHeldReceiptWait();
    const deploying = makeClient(
      { ...buildFakeSafePublicClient(), waitForTransactionReceipt: held.waitForTransactionReceipt },
      makeSpyRoutedFetch({
        "/api/wallets/provision": {
          aa: PREDICTED_SAFE,
          accountKind: "safe_module",
          kind: "deployed",
          txHash: deployHash,
        },
      }),
    );
    const provisioning = deploying.client.provisionPredictedSafe({ safe: PREDICTED_SAFE, eoa: EOA }).then((result) => {
      held.events.push("write resolved");
      return result;
    });
    await vi.waitFor(() => expect(held.waitForTransactionReceipt).toHaveBeenCalled());
    held.release();
    await expect(provisioning).resolves.toMatchObject({
      kind: "deployed",
      txHash: deployHash,
      confirmedBlock: RECEIPT_BLOCK,
    });
    expect(held.events).toEqual([`receipt of ${deployHash} asked`, "receipt returned", "write resolved"]);

    const existing = buildFakeSafePublicClient();
    await makeClient(
      existing,
      makeSpyRoutedFetch({
        "/api/wallets/provision": { aa: PREDICTED_SAFE, accountKind: "safe_module", kind: "already_deployed" },
      }),
    ).client.provisionPredictedSafe({ safe: PREDICTED_SAFE, eoa: EOA });
    expect(existing.waitForTransactionReceipt).not.toHaveBeenCalled();
  });
});

describe("staging before signing", () => {
  const WARNING = "rule 'payday': pays this wallet itself";

  /** A backend whose engine stages every document with `WARNING` sealed to the pusher, and whose relay lands every Safe call. */
  async function stagingClient(moduleEnabled: boolean) {
    const keyPair = await suite.kem.generateKeyPair();
    const engineEncKey = bytesToHex(new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey))) as Hex;
    const relayed: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/sponsorship")) return jsonResponse(FEES_OFF_SPONSORSHIP);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (url.endsWith("/dsl/commit/stage")) {
        const findings = new TextEncoder().encode(JSON.stringify({ messages: [WARNING] }));
        const exchange = await openRequestAndSealReply(
          keyPair.privateKey,
          body.sealed as SealedEnvelope,
          dslSealInfo("anvil", SAFE),
          findings,
        );
        return jsonResponse({ ...makeStagedDslReply(), sealedWarnings: exchange.response });
      }
      if (url.endsWith("/safe/sponsor_exec")) {
        relayed.push(body);
        return jsonResponse({ txHash: "0xabc", success: true });
      }
      throw new Error(`unrouted fetch ${url}`);
    }) as unknown as typeof fetch;
    return { ...makeClient(buildFakeSafePublicClient({ moduleEnabled, engineEncKey }), fetchImpl), relayed };
  }

  /** The `to` of the one Safe transaction `relayed` carries. */
  function relayedSafeCallTarget(relayed: Record<string, unknown>[]): Hex {
    expect(relayed).toHaveLength(1);
    return decodeFunctionData({ abi: SAFE_ABI, data: relayed[0].execTransactionCalldata as Hex }).args[0] as Hex;
  }

  it("starts independent adapter, owner, module, and sealing reads together before staging", async () => {
    const keyPair = await suite.kem.generateKeyPair();
    const engineEncKey = bytesToHex(new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey))) as Hex;
    const adapterClassificationBarrier = buildPromiseBarrier<Hex | undefined>();
    const thresholdBarrier = buildPromiseBarrier<bigint>();
    const ownershipBarrier = buildPromiseBarrier<boolean>();
    const moduleEnabledBarrier = buildPromiseBarrier<boolean>();
    const engineKeyBarrier = buildPromiseBarrier<Hex>();
    const startedReads = new Set<string>();
    const basePublicClient = buildFakeSafePublicClient({ engineEncKey });
    const delayedReadContract = vi.fn(async (request: Parameters<AnafiPublicClient["readContract"]>[0]) => {
      startedReads.add(request.functionName);
      if (request.functionName === "engineEncKey") return engineKeyBarrier.promise;
      if (request.functionName === "getThreshold") return thresholdBarrier.promise;
      if (request.functionName === "isOwner") return ownershipBarrier.promise;
      if (request.functionName === "isModuleEnabled") return moduleEnabledBarrier.promise;
      return basePublicClient.readContract(request);
    });
    let codeReadCount = 0;
    const delayedGetCode = vi.fn(async () => {
      codeReadCount += 1;
      if (codeReadCount === 1) return SAFE_RUNTIME;
      startedReads.add("accountMatchesSafeAdapter");
      return adapterClassificationBarrier.promise;
    });
    const publicClient = {
      ...basePublicClient,
      readContract: delayedReadContract as unknown as AnafiPublicClient["readContract"],
      getCode: delayedGetCode,
    };
    const { client } = makeClient(publicClient, makeSpyRoutedFetch({ "/dsl/commit/stage": makeStagedDslReply() }));

    const stagedDocumentPromise = client.stageDsl({
      safe: SAFE,
      eoa: EOA,
      adapter: SAFE_ADAPTER,
      yaml: EMPTY_RULES_YAML,
      salt: SALT,
      parent: null,
      write: "arm",
    });

    await vi.waitFor(() => {
      expect(startedReads).toEqual(
        new Set([
          "delegationAdapters",
          "engineEncKey",
          "getThreshold",
          "isOwner",
          "isModuleEnabled",
          "accountMatchesSafeAdapter",
        ]),
      );
    });
    adapterClassificationBarrier.release(SAFE_RUNTIME);
    thresholdBarrier.release(1n);
    ownershipBarrier.release(true);
    moduleEnabledBarrier.release(true);
    engineKeyBarrier.release(engineEncKey);

    await expect(stagedDocumentPromise).resolves.toMatchObject({ enableAdapter: false });
  });

  it("returns the engine's findings without asking the wallet, and signs only when the staged document is committed", async () => {
    const { client, wallet, relayed } = await stagingClient(false);

    const stagedDocument = await client.stageDsl({
      safe: SAFE,
      eoa: EOA,
      adapter: SAFE_ADAPTER,
      yaml: EMPTY_RULES_YAML,
      salt: SALT,
      parent: null,
      write: "arm",
    });

    expect(stagedDocument.warnings).toEqual([WARNING]);
    expect(stagedDocument.commitment).toBe(dslCommitment(SALT, EMPTY_RULES_YAML));
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(relayed).toHaveLength(0);

    await expect(client.commitStagedDsl({ staged: stagedDocument })).resolves.toEqual({
      txHash: "0xabc",
      kind: "committed",
      confirmedBlock: RECEIPT_BLOCK,
    });
    expect(wallet.signTypedData).toHaveBeenCalledOnce();
    // An arm over a Safe that has not enabled the adapter batches the enable with the commit.
    expect(relayedSafeCallTarget(relayed)).toBe(MULTI_SEND);
  });

  it("commits an update as the commit alone, never enabling the adapter again", async () => {
    const { client, relayed } = await stagingClient(true);

    const stagedDocument = await client.stageDsl({
      safe: SAFE,
      eoa: EOA,
      adapter: SAFE_ADAPTER,
      yaml: EMPTY_RULES_YAML,
      salt: SALT,
      parent: null,
      write: "update",
    });
    await client.commitStagedDsl({ staged: stagedDocument });

    expect(stagedDocument.enableAdapter).toBe(false);
    expect(relayedSafeCallTarget(relayed)).toBe(DSL_REGISTRY);
  });

  it("refuses to stage an update for a Safe that has not enabled the adapter", async () => {
    const { client } = await stagingClient(false);
    await expect(
      client.stageDsl({
        safe: SAFE,
        eoa: EOA,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
        write: "update",
      }),
    ).rejects.toThrow(/has not enabled adapter/);
  });

  it("refuses to commit a staged document whose attestation lapsed, before any prompt", async () => {
    const { client, wallet } = await stagingClient(true);
    const stagedDocument = await client.stageDsl({
      safe: SAFE,
      eoa: EOA,
      adapter: SAFE_ADAPTER,
      yaml: EMPTY_RULES_YAML,
      salt: SALT,
      parent: null,
      write: "update",
    });

    await expect(
      client.commitStagedDsl({
        staged: { ...stagedDocument, attestationValidUntilUnixSeconds: Math.floor(Date.now() / 1000) - 1 },
      }),
    ).rejects.toThrow(/stage it again/);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  it("after provisioning the Safe, checks it and reads its nonce at the provision's block, above a lagging tip", async () => {
    const provisionBlock = 15n;
    let deployed = false;
    const reads: { read: string; blockNumber: bigint | undefined }[] = [];
    const base = buildFakeSafePublicClient();
    const publicClient: AnafiPublicClient = {
      ...base,
      // The tip the client's node reports stays at 10, below the provision.
      getBlockNumber: vi.fn().mockResolvedValue(10n),
      getCode: vi.fn(async ({ blockNumber }: { blockNumber?: bigint }) => {
        reads.push({ read: "getCode", blockNumber });
        return deployed ? SAFE_RUNTIME : undefined;
      }),
      readContract: vi.fn(async (request: Parameters<AnafiPublicClient["readContract"]>[0]) => {
        reads.push({ read: request.functionName, blockNumber: request.blockNumber });
        return base.readContract(request);
      }) as unknown as AnafiPublicClient["readContract"],
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", blockNumber: provisionBlock }),
    };
    const fetchImpl = makeSpyRoutedFetch({
      "/api/wallets/provision": () => {
        deployed = true;
        return { aa: PREDICTED_SAFE, accountKind: "safe_module", kind: "deployed", txHash: `0x${"d0".repeat(32)}` };
      },
      "/dsl/commit/stage": makeStagedDslReply(),
      "/safe/sponsor_exec": { txHash: "0xabc", success: true },
    });
    const { client } = makeClient(publicClient, fetchImpl);

    const staged = await client.stageDsl({
      safe: PREDICTED_SAFE,
      eoa: EOA,
      adapter: SAFE_ADAPTER,
      yaml: EMPTY_RULES_YAML,
      salt: SALT,
      parent: null,
      write: "arm",
    });
    expect(staged.minReadBlock).toBe(provisionBlock);
    const readsBeforeCommit = reads.length;
    await client.commitStagedDsl({ staged });

    const safeReadsAfterProvision = reads
      .filter(({ read }) => !["engineEncKey", "proxyCreationCode"].includes(read))
      .slice(1);
    expect(safeReadsAfterProvision.map(({ read }) => read)).toEqual(
      expect.arrayContaining([
        "getThreshold",
        "isOwner",
        "isModuleEnabled",
        "delegationAdapters",
        "getCode",
        "masterCopy",
        "nonce",
      ]),
    );
    expect(safeReadsAfterProvision.every(({ blockNumber }) => blockNumber === provisionBlock)).toBe(true);
    expect(reads.slice(readsBeforeCommit)).toEqual([{ read: "nonce", blockNumber: provisionBlock }]);
  });

  it("reports a provision's block as soon as it lands, even when the stage after it fails", async () => {
    let deployed = false;
    const publicClient: AnafiPublicClient = {
      ...buildFakeSafePublicClient(),
      getCode: vi.fn(async () => (deployed ? SAFE_RUNTIME : undefined)),
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", blockNumber: 15n }),
    };
    const fetchImpl = makeSpyRoutedFetch({
      "/api/wallets/provision": () => {
        deployed = true;
        return { aa: PREDICTED_SAFE, accountKind: "safe_module", kind: "deployed", txHash: `0x${"d0".repeat(32)}` };
      },
      // The engine echoes another adapter, so the stage fails after the provision.
      "/dsl/commit/stage": makeStagedDslReply(OTHER_ADAPTER),
    });
    const { client } = makeClient(publicClient, fetchImpl);
    const onProvisioned = vi.fn();

    await expect(
      client.stageDsl({
        safe: PREDICTED_SAFE,
        eoa: EOA,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
        write: "arm",
        onProvisioned,
      }),
    ).rejects.toThrow(/echoed adapter/);
    expect(onProvisioned).toHaveBeenCalledOnce();
    expect(onProvisioned).toHaveBeenCalledWith(15n);
  });

  it("reads a null code answer as no code, and as a node behind the block where the Safe is known to have code", async () => {
    vi.useFakeTimers();
    try {
      /** A real viem public client over a node that answers each `eth_getCode` with the next of `answers`. */
      const nodeAnswering = (answers: (Hex | null)[]) =>
        createPublicClient({
          transport: custom(
            { request: async ({ method }: { method: string }) => (method === "eth_getCode" ? answers.shift() : null) },
            { retryCount: 0 },
          ),
        }) as unknown as AnafiPublicClient;
      const pinned = { block: 15n, deadline: Date.now() + 20_000 };

      const absent = makeClient(nodeAnswering([null, null]), makeSpyRoutedFetch({})).client;
      await expect(absent.isWalletDeployed(SAFE)).resolves.toBe(false);
      await expect(absent.isWalletDeployed(SAFE, pinned)).resolves.toBe(false);

      const behind = makeClient(nodeAnswering([null, SAFE_RUNTIME]), makeSpyRoutedFetch({})).client;
      const reading = behind.isWalletDeployed(SAFE, { ...pinned, accountHasCode: true });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(reading).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("backend failures", () => {
  it("reports the signature before it carries the relay error", async () => {
    const progress: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/sponsorship")) return jsonResponse(FEES_OFF_SPONSORSHIP);
      if (url.endsWith("/dsl/commit/stage")) return jsonResponse(makeStagedDslReply());
      progress.push("relay");
      return new Response("could not finish the Safe transaction", { status: 502 });
    }) as unknown as typeof fetch;
    const { client } = makeClient(buildFakeSafePublicClient(), fetchImpl);

    const error = await client
      .commitDslFromSafe({
        safe: SAFE,
        eoa: EOA,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
        onSigned: () => progress.push("signed"),
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );

    expect(error).toBeInstanceOf(BackendRequestError);
    expect((error as BackendRequestError).status).toBe(502);
    expect((error as BackendRequestError).responseText).toBe("could not finish the Safe transaction");
    expect(progress).toEqual(["signed", "relay"]);
  });

  it("reports a request that got no answer with no status", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    const { client } = makeClient(buildFakeSafePublicClient(), fetchImpl);

    const error = await client.provisionPredictedSafe({ safe: PREDICTED_SAFE, eoa: EOA }).then(
      () => null,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(BackendRequestError);
    expect((error as BackendRequestError).status).toBeNull();
    expect((error as Error).cause).toBeInstanceOf(TypeError);
  });
});

describe("recover", () => {
  const ENGINE_SIGNING_KEY = `0x${"42".repeat(32)}` as Hex;
  const IMPOSTOR_SIGNING_KEY = `0x${"43".repeat(32)}` as Hex;
  const RECOVERED_STATE: RecoveredUserState = {
    dsl: { status: "active", yaml: EMPTY_RULES_YAML, version: 1, commitment: dslCommitment(SALT, EMPTY_RULES_YAML) },
    tenant: { state: "active", adapter: SAFE_ADAPTER, since_block: 7, reason: null },
    verified_notification_email: null,
  };

  /**
   * A client whose recover relay opens each request as the engine and answers
   * {@link RECOVERED_STATE}, signed by `signingKey` over the nonce that
   * `nonceToSign` derives from the request's own SIWE nonce. The registry
   * names {@link ENGINE_SIGNING_KEY}'s address as the engine's signing key.
   */
  async function buildClientWithFakeRecoverRelay(params: {
    signingKey: Hex;
    nonceToSign: (requestNonce: string) => string;
  }) {
    const engineKeyPair = await suite.kem.generateKeyPair();
    const engineEncKey = bytesToHex(new Uint8Array(await suite.kem.serializePublicKey(engineKeyPair.publicKey)));
    const openedRequests: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.endsWith(`/api/wallets/${SAFE}/recover`)) throw new Error(`unrouted fetch ${url}`);
      const { sealed } = JSON.parse(String(init?.body)) as { sealed: SealedEnvelope };
      const recipient = await suite.createRecipientContext({
        recipientKey: engineKeyPair.privateKey,
        enc: new Uint8Array(sealed.kem_pk),
        info: CONFIDENTIAL_CALL_REQUEST_INFO,
      });
      const request = JSON.parse(new TextDecoder().decode(await recipient.open(new Uint8Array(sealed.ct)))) as {
        siwe_message: string;
      };
      openedRequests.push(request);
      const requestNonce = /^Nonce: (\S+)$/m.exec(request.siwe_message)?.[1];
      if (requestNonce === undefined) throw new Error("the recover request's SIWE message carries no nonce");
      const engineSig = await sign({
        hash: recoverResponseDigest(params.nonceToSign(requestNonce), RECOVERED_STATE),
        privateKey: params.signingKey,
        to: "hex",
      });
      const reply = new TextEncoder().encode(JSON.stringify({ state: RECOVERED_STATE, engine_sig: engineSig }));
      return jsonResponse(
        (await openRequestAndSealReply(engineKeyPair.privateKey, sealed, CONFIDENTIAL_CALL_REQUEST_INFO, reply))
          .response,
      );
    }) as unknown as typeof fetch;
    const publicClient = buildFakeSafePublicClient({
      engineEncKey,
      engineSigKey: privateKeyToAccount(ENGINE_SIGNING_KEY).address,
    });
    const { client, wallet } = makeClient(publicClient, fetchImpl);
    wallet.signMessage.mockResolvedValue(OWNER_SIG);
    return { client, openedRequests };
  }

  it("seals the requested wallet into the request and returns the state the engine key signed for its nonce", async () => {
    const { client, openedRequests } = await buildClientWithFakeRecoverRelay({
      signingKey: ENGINE_SIGNING_KEY,
      nonceToSign: (requestNonce) => requestNonce,
    });
    await expect(client.recover({ aa: SAFE, eoa: EOA })).resolves.toEqual(RECOVERED_STATE);
    expect(openedRequests).toEqual([expect.objectContaining({ aa: SAFE, signature: OWNER_SIG })]);
  });

  it("rejects a correctly sealed reply that another key signed", async () => {
    const { client } = await buildClientWithFakeRecoverRelay({
      signingKey: IMPOSTOR_SIGNING_KEY,
      nonceToSign: (requestNonce) => requestNonce,
    });
    await expect(client.recover({ aa: SAFE, eoa: EOA })).rejects.toThrow(/not the registry's engineSigKey/);
  });

  it("rejects a correctly sealed reply that the engine key signed for another request's nonce", async () => {
    const { client } = await buildClientWithFakeRecoverRelay({
      signingKey: ENGINE_SIGNING_KEY,
      nonceToSign: () => "an-earlier-request-nonce",
    });
    await expect(client.recover({ aa: SAFE, eoa: EOA })).rejects.toThrow(/not the registry's engineSigKey/);
  });
});

describe("sealed staging refusals", () => {
  const EMAIL_REFUSAL_MESSAGE = "the document names an email this wallet has not verified";

  /** A client whose stage relay opens each push as the engine and answers `status` with `refusal` sealed. */
  async function clientRefusedWith(refusal: string, status: number) {
    const keyPair = await suite.kem.generateKeyPair();
    const enginePublicKey = bytesToHex(new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey))) as Hex;
    const stagedFrames: Uint8Array[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/dsl/commit/stage")) throw new Error(`unrouted fetch ${url}`);
      const body = JSON.parse(String(init?.body)) as { sealed: SealedEnvelope };
      const exchange = await openRequestAndSealReply(
        keyPair.privateKey,
        body.sealed,
        dslSealInfo("anvil", SAFE),
        new TextEncoder().encode(refusal),
      );
      stagedFrames.push(exchange.request);
      return jsonResponse({ error: "invalid_dsl", sealed_error: exchange.response }, status);
    }) as unknown as typeof fetch;
    const { client, wallet } = makeClient(buildFakeSafePublicClient({ engineEncKey: enginePublicKey }), fetchImpl);
    return { client, wallet, stagedFrames };
  }

  function emailRefusal(reason?: string): string {
    return JSON.stringify({ message: EMAIL_REFUSAL_MESSAGE, ...(reason === undefined ? {} : { reason }) });
  }

  it("throws the exported email-verification error for the typed refusal reason, keeping the engine's reason", async () => {
    const { client } = await clientRefusedWith(emailRefusal("notification_email_not_verified"), 422);
    const error = await client
      .commitDslFromSafe({
        safe: SAFE,
        eoa: EOA,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(NotificationEmailNotVerifiedError);
    expect(error).toBeInstanceOf(DslStageRefusedError);
    expect((error as NotificationEmailNotVerifiedError).status).toBe(422);
    expect((error as NotificationEmailNotVerifiedError).refusal).toBe(EMAIL_REFUSAL_MESSAGE);
  });

  it("throws every untyped staging refusal as a 422 carrying the engine's own reason", async () => {
    const { client } = await clientRefusedWith(emailRefusal(), 422);
    const error = await client
      .commitDslFromSafe({
        safe: SAFE,
        eoa: EOA,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(DslStageRefusedError);
    expect(error).not.toBeInstanceOf(NotificationEmailNotVerifiedError);
    expect(error).not.toBeInstanceOf(DslStaleParentError);
    expect((error as Error).message).toContain(EMAIL_REFUSAL_MESSAGE);
    expect((error as DslStageRefusedError).status).toBe(422);
    expect((error as DslStageRefusedError).refusal).toBe(EMAIL_REFUSAL_MESSAGE);
  });

  it("seals the parent the caller built on into the staged frame", async () => {
    const parent = { hash: `0x${"77".repeat(32)}` as Hex, version: 9 };
    const { client, stagedFrames } = await clientRefusedWith(emailRefusal(), 422);
    await client
      .commitDslFromSafe({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent })
      .catch(() => undefined);
    expect(bytesToHex(stagedFrames[0])).toBe(bytesToHex(dslStagePayload(SAFE_ADAPTER, SALT, EMPTY_RULES_YAML, parent)));
  });

  it("types a 409 stale-parent refusal with the chain's current document, before any owner prompt", async () => {
    const { json, currentHash, currentVersion } = vectors.dslStageRefusalStaleParent;
    const { client, wallet } = await clientRefusedWith(json, 409);
    const error = await client
      .commitDslFromSafe({
        safe: SAFE,
        eoa: EOA,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(DslStaleParentError);
    expect((error as DslStaleParentError).current).toEqual({ hash: currentHash, version: Number(currentVersion) });
    expect((error as Error).message).toContain("the automation changed since this document was built");
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  it("reads a stale-parent refusal naming no document as a wallet that never committed", async () => {
    const { client } = await clientRefusedWith(vectors.dslStageRefusalStaleParent.noDocumentJson, 409);
    const parent = { hash: `0x${"77".repeat(32)}` as Hex, version: 9 };
    const error = await client
      .armSafe({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(DslStaleParentError);
    expect((error as DslStaleParentError).current).toBeNull();
  });
});

describe("readDslCommitmentAtBlock", () => {
  it("reads the registry at the block it names, bare or pinned, and maps an uncommitted wallet to null", async () => {
    const commitment = { hash: `0x${"5a".repeat(32)}` as Hex, version: 4 };
    const readBlocks: (bigint | undefined)[] = [];
    const publicClient: AnafiPublicClient = {
      ...buildFakeSafePublicClient(),
      readContract: vi.fn(async ({ functionName, args, blockNumber }) => {
        if (functionName !== "commitments") throw new Error(`unexpected read ${functionName}`);
        readBlocks.push(blockNumber);
        return args?.[0] === SAFE ? [commitment.hash, BigInt(commitment.version)] : [`0x${"00".repeat(32)}`, 0n];
      }) as unknown as AnafiPublicClient["readContract"],
    };
    const { client } = makeClient(publicClient, makeSpyRoutedFetch({}));
    await expect(client.readDslCommitmentAtBlock(SAFE, 700n)).resolves.toEqual(commitment);
    await expect(client.readDslCommitmentAtBlock(EOA, 700n)).resolves.toBeNull();
    await expect(
      client.readDslCommitmentAtBlock(SAFE, { block: 812n, deadline: Date.now() + 20_000 }),
    ).resolves.toEqual(commitment);
    expect(readBlocks).toEqual([700n, 700n, 812n]);
  });
});

describe("readEngineSyncedHeight", () => {
  /** A client whose `GET /health/deep` answers `body` with `status`, or fails with `failure`. */
  function clientAnsweringHealth(answer: { status: number; body: unknown } | { failure: Error }) {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("http://backend/health/deep");
      expect(init?.method ?? "GET").toBe("GET");
      if ("failure" in answer) throw answer.failure;
      return new Response(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body), {
        status: answer.status,
      });
    }) as unknown as typeof fetch;
    return makeClient(buildFakeSafePublicClient(), fetchImpl).client;
  }

  it("reads the engine's fold cursor from the deep health body", async () => {
    const client = clientAnsweringHealth({
      status: 200,
      body: { status: "ok", engine: { reachable: true, synced_block_height: 4812 } },
    });
    await expect(client.readEngineSyncedHeight()).resolves.toBe(4812n);
  });

  it("answers null, never a height, for every reply that does not carry one", async () => {
    const answers = [
      { status: 200, body: { engine: { reachable: true, synced_block_height: null } } },
      { status: 200, body: { engine: { reachable: false } } },
      { status: 200, body: { status: "ok" } },
      { status: 200, body: { engine: { synced_block_height: -1 } } },
      { status: 200, body: { engine: { synced_block_height: 1.5 } } },
      { status: 200, body: { engine: { synced_block_height: "4812" } } },
      { status: 200, body: "not json" },
      { status: 503, body: { status: "degraded", engine: { reachable: true, synced_block_height: 4812 } } },
      { failure: new TypeError("Failed to fetch") },
    ];
    for (const answer of answers) {
      await expect(clientAnsweringHealth(answer).readEngineSyncedHeight()).resolves.toBeNull();
    }
  });
});

/** The one transaction that the owner's wallet sent: its sender, its target, and the `execTransaction` it carries. */
function ownerSentExecTransaction(wallet: { sendTransaction: ReturnType<typeof vi.fn> }) {
  expect(wallet.sendTransaction).toHaveBeenCalledOnce();
  const [{ account, to, data }] = wallet.sendTransaction.mock.calls[0] as [{ account: Hex; to: Hex; data: Hex }];
  const exec = decodeFunctionData({ abi: SAFE_ABI, data });
  expect(exec.functionName).toBe("execTransaction");
  return { account, to, innerCalldata: exec.args[2] as Hex, signatures: exec.args[9] as Hex };
}

describe("who pays for an owner operation", () => {
  it("relays a sponsored account's operation while fees are on", async () => {
    const fetchImpl = makeSpyRoutedFetch({
      "/sponsorship": { feesOn: true, sponsored: true },
      "/safe/sponsor_exec": { txHash: "0xabc", success: true },
    });
    const { client, wallet } = makeClient(buildFakeSafePublicClient(), fetchImpl);
    await expect(client.disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).resolves.toEqual({
      txHash: "0xabc",
      success: true,
      confirmedBlock: RECEIPT_BLOCK,
    });
    expect(postedBodies(fetchImpl)).toHaveLength(1);
    expect(wallet.signTypedData).toHaveBeenCalledOnce();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  it("sends an unsponsored account's operation from the owner's EOA under the pre-validated signature, with no typed-data prompt and no relay", async () => {
    const fetchImpl = makeSpyRoutedFetch(UNSPONSORED_WITH_FEES_ON);
    const { client, wallet } = makeClient(buildOwnerSentPublicClient(), fetchImpl);
    await expect(client.disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).resolves.toEqual({
      txHash: OWNER_TX_HASH,
      success: true,
      confirmedBlock: RECEIPT_BLOCK,
    });
    const sent = ownerSentExecTransaction(wallet);
    expect([sent.account, sent.to]).toEqual([EOA, SAFE]);
    expect(decodeFunctionData({ abi: SAFE_ABI, data: sent.innerCalldata }).functionName).toBe("disableModule");
    // Safe's `v = 1` slot: `r` is the owner left-padded to 32 bytes, and `s` is zero.
    expect(size(sent.signatures)).toBe(65);
    expect(getAddress(slice(sent.signatures, 12, 32))).toBe(getAddress(EOA));
    expect(hexToBigInt(slice(sent.signatures, 32, 64))).toBe(0n);
    expect(hexToNumber(slice(sent.signatures, 64, 65))).toBe(1);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(postedBodies(fetchImpl)).toHaveLength(0);
  });

  it("reads an ExecutionFailure of the Safe in the owner's receipt as an inner revert", async () => {
    const fetchImpl = makeSpyRoutedFetch({ ...UNSPONSORED_WITH_FEES_ON, "/dsl/commit/stage": makeStagedDslReply() });
    const { client } = makeClient(
      buildOwnerSentPublicClient({ receiptLogs: [{ address: SAFE, topics: [SAFE_EXECUTION_FAILURE_TOPIC] }] }),
      fetchImpl,
    );
    await expect(
      client.commitDslFromSafe({
        safe: SAFE,
        eoa: EOA,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
      }),
    ).resolves.toEqual({
      txHash: OWNER_TX_HASH,
      kind: "inner_reverted",
      confirmedBlock: RECEIPT_BLOCK,
    });
  });

  it("rejects an owner-sent transaction whose receipt reports a revert", async () => {
    const { client } = makeClient(
      buildOwnerSentPublicClient({ moduleEnabled: false, receiptStatus: "reverted" }),
      makeSpyRoutedFetch(UNSPONSORED_WITH_FEES_ON),
    );
    await expect(client.enableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).rejects.toThrow(
      `owner transaction ${OWNER_TX_HASH} reverted`,
    );
  });

  it("rejects an owner-sent receipt that carries no block", async () => {
    const publicClient = {
      ...buildOwnerSentPublicClient({ moduleEnabled: false }),
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", logs: [] }),
    };
    const { client } = makeClient(publicClient, makeSpyRoutedFetch(UNSPONSORED_WITH_FEES_ON));
    await expect(client.enableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).rejects.toThrow(
      /invalid blockNumber/,
    );
  });

  it("deploys an unsponsored owner's predicted Safe from the owner's EOA, with the factory arguments the prediction derives from", async () => {
    let deployed = false;
    const publicClient = {
      ...buildOwnerSentPublicClient(),
      getCode: vi.fn(async () => (deployed ? SAFE_RUNTIME : undefined)),
    };
    const fetchImpl = makeSpyRoutedFetch(UNSPONSORED_WITH_FEES_ON);
    const { client, wallet } = makeClient(publicClient, fetchImpl);
    wallet.sendTransaction.mockImplementation(async () => {
      deployed = true;
      return OWNER_TX_HASH;
    });
    await expect(client.provisionPredictedSafe({ safe: PREDICTED_SAFE, eoa: EOA })).resolves.toEqual({
      aa: PREDICTED_SAFE,
      accountKind: "safe_module",
      kind: "deployed",
      txHash: OWNER_TX_HASH,
      confirmedBlock: RECEIPT_BLOCK,
    });
    const [{ account, to, data }] = wallet.sendTransaction.mock.calls[0] as [{ account: Hex; to: Hex; data: Hex }];
    expect([account, to]).toEqual([EOA, PROXY_FACTORY]);
    const created = decodeFunctionData({ abi: SAFE_PROXY_FACTORY_ABI, data });
    expect(created.functionName).toBe("createProxyWithNonce");
    expect(created.args).toEqual([
      SINGLETON,
      safeSetupInitializer({ owner: EOA, toL2Setup: TO_L2_SETUP, singletonL2: SINGLETON_L2 }),
      safeSaltNonce(EOA),
    ]);
    expect(postedBodies(fetchImpl)).toHaveLength(0);
  });

  it("checks an owner-sent deploy at its receipt's block, and asks a node behind that block again", async () => {
    vi.useFakeTimers();
    try {
      const deployBlock = 15n;
      let deployed = false;
      const codeReads: (bigint | undefined)[] = [];
      const getCode = vi.fn(async ({ blockNumber }: { blockNumber?: bigint }) => {
        codeReads.push(blockNumber);
        if (!deployed) return undefined;
        // The first read at the deploy's block reaches a node below it.
        if (codeReads.filter((block) => block === deployBlock).length === 1)
          throw new InvalidInputRpcError(new Error("unsupported block number"));
        return SAFE_RUNTIME;
      });
      const publicClient = {
        ...buildOwnerSentPublicClient(),
        getCode,
        waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", logs: [], blockNumber: deployBlock }),
      };
      const { client, wallet } = makeClient(publicClient, makeSpyRoutedFetch(UNSPONSORED_WITH_FEES_ON));
      wallet.sendTransaction.mockImplementation(async () => {
        deployed = true;
        return OWNER_TX_HASH;
      });
      const provisioning = client.provisionPredictedSafe({ safe: PREDICTED_SAFE, eoa: EOA });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(provisioning).resolves.toMatchObject({ kind: "deployed", confirmedBlock: deployBlock });
      expect(codeReads).toEqual([undefined, deployBlock, deployBlock]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("revokes an unsponsored account over a delisted adapter, which the relay refuses to pay for", async () => {
    const { client, wallet } = makeClient(
      buildOwnerSentPublicClient({ liveAdapters: [OTHER_ADAPTER] }),
      makeSpyRoutedFetch(UNSPONSORED_WITH_FEES_ON),
    );
    await expect(client.disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).resolves.toEqual({
      txHash: OWNER_TX_HASH,
      success: true,
      confirmedBlock: RECEIPT_BLOCK,
    });
    expect(wallet.sendTransaction).toHaveBeenCalledOnce();
  });

  it("revokes from the owner's EOA when the sponsorship read fails, with no relay", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/sponsorship")) return new Response("engine unreachable", { status: 503 });
      throw new Error(`unrouted fetch ${url}`);
    }) as unknown as typeof fetch;
    const { client, wallet } = makeClient(buildOwnerSentPublicClient(), fetchImpl);
    await expect(client.disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).resolves.toEqual({
      txHash: OWNER_TX_HASH,
      success: true,
      confirmedBlock: RECEIPT_BLOCK,
    });
    const sent = ownerSentExecTransaction(wallet);
    expect([sent.account, sent.to]).toEqual([EOA, SAFE]);
    expect(decodeFunctionData({ abi: SAFE_ABI, data: sent.innerCalldata }).functionName).toBe("disableModule");
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(postedBodies(fetchImpl)).toHaveLength(0);
  });

  it("names the self-funded path when the sponsorship read fails and the owner holds no gas", async () => {
    const fetchImpl = vi.fn(async () => new Response("engine unreachable", { status: 503 })) as unknown as typeof fetch;
    const { client, wallet } = makeClient(buildOwnerSentPublicClient({ ownerBalanceWei: 0n }), fetchImpl);
    await expect(client.disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).rejects.toThrow(
      /holds no gas.*self-funded path.*Safe itself.*wallet UI/,
    );
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  it("keeps the failed sponsorship read as the cause when the owner's balance cannot be read either", async () => {
    const fetchImpl = vi.fn(async () => new Response("engine unreachable", { status: 503 })) as unknown as typeof fetch;
    const publicClient = {
      ...buildOwnerSentPublicClient(),
      getBalance: vi.fn().mockRejectedValue(new Error("RPC down")),
    };
    const { client, wallet } = makeClient(publicClient, fetchImpl);
    const refused = await client
      .disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toMatch(/balance of owner .* could not be read: Error: RPC down/);
    expect(String((refused as Error).cause)).toMatch(/sponsorship failed: 503/);
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  it("still fails an arming write when the sponsorship read fails", async () => {
    const fetchImpl = vi.fn(async () => new Response("engine unreachable", { status: 503 })) as unknown as typeof fetch;
    const { client, wallet } = makeClient(buildOwnerSentPublicClient({ moduleEnabled: false }), fetchImpl);
    await expect(client.enableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).rejects.toThrow(
      /sponsorship/,
    );
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });
});
