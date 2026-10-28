import { bytesToHex, decodeFunctionData, getAddress, keccak256 } from "viem";
import { CONFIDENTIAL_CALL_REQUEST_INFO } from "../src/channel";
import { dslSealInfo, suite, type SealedEnvelope } from "../src/seal";
import { SAFE_ABI } from "../src/abi";
import { describe, expect, it, vi } from "vitest";
import { createAnafiClient, type AnafiPublicClient } from "../src/client";
import { predictSafeAddress } from "../src/safe";
import { dslCommitment, dslStagePayload, DslStaleParentError } from "../src/dsl";
import type { Hex } from "../src/types";
import { NotificationEmailNotVerifiedError } from "../src/notificationEmail";
import { BackendRequestError, DslStageRefusedError } from "../src/backendErrors";
import { openRequestAndSealReply } from "./channelHarness";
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

function makeSpyRoutedFetch(routes: Record<string, unknown | ((body: Record<string, unknown>) => unknown)>): typeof fetch {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const route = Object.entries(routes).find(([suffix]) => url.endsWith(suffix));
    if (!route) throw new Error(`unrouted fetch ${url}`);
    const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    const answer = typeof route[1] === "function" ? (route[1] as (value: Record<string, unknown>) => unknown)(body) : route[1];
    return jsonResponse(answer);
  }) as unknown as typeof fetch;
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

function buildFakeSafePublicClient(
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
    liveAdapters = [SAFE_ADAPTER, OTHER_ADAPTER],
    engineEncKey = `0x${"11".repeat(32)}` as Hex
  } = options;
  return {
    readContract: vi.fn(async ({ address, functionName, args }) => {
      if (functionName === "delegationAdapters") return liveAdapters;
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
    getBlockNumber: vi.fn().mockResolvedValue(10n),
    waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success" }),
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
        safe: { singleton: SINGLETON, singletonL2: SINGLETON_L2, toL2Setup: TO_L2_SETUP, proxyFactory: PROXY_FACTORY, multiSend: MULTI_SEND },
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
    await expect(client.commitDslFromSafe({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null })).rejects.toThrow(/echoed adapter/);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  it("does not report committed when the relayed Safe execution failed internally", async () => {
    const fetchImpl = makeSpyRoutedFetch({
      "/dsl/commit/stage": makeStagedDslReply(),
      "/safe/sponsor_exec": { txHash: "0xdead", success: false },
    });
    const { client } = makeClient(buildFakeSafePublicClient(), fetchImpl);
    await expect(client.commitDslFromSafe({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null })).resolves.toEqual({
      txHash: "0xdead",
      kind: "inner_reverted",
    });
  });

  it("propagates a module-state RPC failure rather than treating it as disabled", async () => {
    const fetchImpl = makeSpyRoutedFetch({});
    const { client, wallet } = makeClient(buildFakeSafePublicClient({ moduleError: new Error("rpc unavailable") }), fetchImpl);
    await expect(client.commitDslFromSafe({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null })).rejects.toThrow("rpc unavailable");
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  it("uses one plain Safe call for standalone enable and disable", async () => {
    const fetchImpl = makeSpyRoutedFetch({ "/safe/sponsor_exec": { txHash: "0xabc", success: true } });
    const { client } = makeClient(buildFakeSafePublicClient({ moduleEnabled: false }), fetchImpl);
    await expect(client.enableSafeModule({ safe: SAFE, adapter: SAFE_ADAPTER })).resolves.toEqual({ txHash: "0xabc", success: true });
    await expect(client.disableSafeModule({ safe: SAFE, adapter: SAFE_ADAPTER })).resolves.toEqual({ txHash: "0xabc", success: true });
    const bodies = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.map(([, init]) => JSON.parse(init.body as string));
    expect(bodies).toHaveLength(2);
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
      const next = !remaining ? SAFE_MODULE_SENTINEL : release === "1.3.0" ? modules[from + Number(pageSize)] : page[page.length - 1];
      return [page, next];
    });
    return { ...base, readContract: readContract as unknown as AnafiPublicClient["readContract"] };
  }

  // Sixty modules, the adapter first on the second 50-module page: the one a walk resuming at
  // 1.3.0's `next` would skip.
  const PAGED_MODULES = Array.from({ length: 60 }, (_, index) => (
    index === 50 ? SAFE_ADAPTER : getAddress(`0x${"b0".repeat(18)}${index.toString(16).padStart(4, "0")}`)
  ));

  function disabledPredecessor(fetchImpl: typeof fetch): Hex {
    const [[, init]] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const exec = decodeFunctionData({ abi: SAFE_ABI, data: JSON.parse(init.body as string).execTransactionCalldata });
    const disable = decodeFunctionData({ abi: SAFE_ABI, data: exec.args[2] as Hex });
    expect(disable.functionName).toBe("disableModule");
    expect(disable.args[1]).toBe(SAFE_ADAPTER);
    return disable.args[0] as Hex;
  }

  it.each(["1.3.0", "1.4.1+"] as const)("disables an adapter on the second module page of a %s Safe", async (release) => {
    const fetchImpl = makeSpyRoutedFetch({ "/safe/sponsor_exec": { txHash: "0xabc", success: true } });
    const { client } = makeClient(buildFakePagedModulesPublicClient(PAGED_MODULES, release), fetchImpl);
    await expect(client.disableSafeModule({ safe: SAFE, adapter: SAFE_ADAPTER })).resolves.toEqual({ txHash: "0xabc", success: true });
    expect(disabledPredecessor(fetchImpl)).toBe(PAGED_MODULES[49]);
  });

  it("rejects a delisted Safe adapter before requesting an owner signature", async () => {
    const { client, wallet } = makeClient(buildFakeSafePublicClient({ liveAdapters: [OTHER_ADAPTER] }), makeSpyRoutedFetch({}));

    await expect(client.disableSafeModule({ safe: SAFE, adapter: SAFE_ADAPTER })).rejects.toThrow(
      /deployment will not pay for the revoke.*Safe itself.*wallet UI/
    );
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  it("predicts the Safe of the configured release, its L2 pair included", async () => {
    const { client } = makeClient(buildFakeSafePublicClient(), makeSpyRoutedFetch({}));
    const release = { proxyFactory: PROXY_FACTORY, singleton: SINGLETON, singletonL2: SINGLETON_L2, toL2Setup: TO_L2_SETUP };
    const predicted = await client.predictSafe(EOA);
    expect(predicted).toBe(predictSafeAddress({ ...release, proxyCreationCode: "0x60006000", owner: EOA }));
    expect(predicted).not.toBe(predictSafeAddress({ ...release, singletonL2: SINGLETON, proxyCreationCode: "0x60006000", owner: EOA }));
  });

  it("rejects a provisioning response for another account", async () => {
    const publicClient = buildFakeSafePublicClient({ deployed: false });
    const provisionedElsewhere = `0x${"99".repeat(20)}` as Hex;
    const fetchImpl = makeSpyRoutedFetch({ "/api/wallets/provision": { aa: provisionedElsewhere, accountKind: "safe_module", kind: "deployed" } });
    const { client, wallet } = makeClient(publicClient, fetchImpl);
    const predicted = await client.predictSafe(EOA);
    await expect(client.armSafe({ safe: predicted, eoa: EOA, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null })).rejects.toThrow(/provisioning returned/);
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
    });
    return { waitForTransactionReceipt, events, release: () => receipt.release() };
  }

  it("resolves a relayed Safe write only after this client's RPC returns its receipt", async () => {
    const held = buildHeldReceiptWait();
    const publicClient = { ...buildFakeSafePublicClient({ moduleEnabled: false }), waitForTransactionReceipt: held.waitForTransactionReceipt };
    const { client } = makeClient(publicClient, makeSpyRoutedFetch({ "/safe/sponsor_exec": { txHash: "0xabc", success: true } }));
    const enabling = client.enableSafeModule({ safe: SAFE, adapter: SAFE_ADAPTER }).then((result) => {
      held.events.push("write resolved");
      return result;
    });

    await vi.waitFor(() => expect(held.waitForTransactionReceipt).toHaveBeenCalled());
    held.release();
    await expect(enabling).resolves.toEqual({ txHash: "0xabc", success: true });
    expect(held.events).toEqual(["receipt of 0xabc asked", "receipt returned", "write resolved"]);
  });

  it("keeps the relay's outcome when this client's RPC never returns the receipt", async () => {
    const publicClient = { ...buildFakeSafePublicClient(), waitForTransactionReceipt: vi.fn().mockRejectedValue(new Error("receipt wait timed out")) };
    const fetchImpl = makeSpyRoutedFetch({ "/dsl/commit/stage": makeStagedDslReply(), "/safe/sponsor_exec": { txHash: "0xdead", success: true } });
    const { client } = makeClient(publicClient, fetchImpl);
    // Silences the expected warning; the contract is the resolved outcome below.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(client.commitDslFromSafe({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null })).resolves.toEqual({
      txHash: "0xdead",
      kind: "committed",
    });
    warn.mockRestore();
  });

  it("resolves a deployment only after this client's RPC returns its receipt, and waits for no Safe that already existed", async () => {
    const deployHash = `0x${"d0".repeat(32)}` as Hex;
    const held = buildHeldReceiptWait();
    const deploying = makeClient(
      { ...buildFakeSafePublicClient(), waitForTransactionReceipt: held.waitForTransactionReceipt },
      makeSpyRoutedFetch({ "/api/wallets/provision": { aa: SAFE, accountKind: "safe_module", kind: "deployed", txHash: deployHash } }),
    );
    const provisioning = deploying.client.provisionWallet(EOA).then((result) => {
      held.events.push("write resolved");
      return result;
    });
    await vi.waitFor(() => expect(held.waitForTransactionReceipt).toHaveBeenCalled());
    held.release();
    await expect(provisioning).resolves.toMatchObject({ kind: "deployed", txHash: deployHash });
    expect(held.events).toEqual([`receipt of ${deployHash} asked`, "receipt returned", "write resolved"]);

    const existing = buildFakeSafePublicClient();
    await makeClient(existing, makeSpyRoutedFetch({ "/api/wallets/provision": { aa: SAFE, accountKind: "safe_module", kind: "already_deployed" } })).client.provisionWallet(EOA);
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
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (url.endsWith("/dsl/commit/stage")) {
        const findings = new TextEncoder().encode(JSON.stringify({ messages: [WARNING] }));
        const exchange = await openRequestAndSealReply(keyPair.privateKey, body.sealed as SealedEnvelope, dslSealInfo("anvil", SAFE), findings);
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

    const stagedDocumentPromise = client.stageDsl({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null, write: "arm" });

    await vi.waitFor(() => {
      expect(startedReads).toEqual(new Set(["delegationAdapters", "engineEncKey", "getThreshold", "isOwner", "isModuleEnabled", "accountMatchesSafeAdapter"]));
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

    const stagedDocument = await client.stageDsl({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null, write: "arm" });

    expect(stagedDocument.warnings).toEqual([WARNING]);
    expect(stagedDocument.commitment).toBe(dslCommitment(SALT, EMPTY_RULES_YAML));
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(relayed).toHaveLength(0);

    await expect(client.commitStagedDsl({ staged: stagedDocument })).resolves.toEqual({ txHash: "0xabc", kind: "committed" });
    expect(wallet.signTypedData).toHaveBeenCalledOnce();
    // An arm over a Safe that has not enabled the adapter batches the enable with the commit.
    expect(relayedSafeCallTarget(relayed)).toBe(MULTI_SEND);
  });

  it("commits an update as the commit alone, never enabling the adapter again", async () => {
    const { client, relayed } = await stagingClient(true);

    const stagedDocument = await client.stageDsl({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null, write: "update" });
    await client.commitStagedDsl({ staged: stagedDocument });

    expect(stagedDocument.enableAdapter).toBe(false);
    expect(relayedSafeCallTarget(relayed)).toBe(DSL_REGISTRY);
  });

  it("refuses to stage an update for a Safe that has not enabled the adapter", async () => {
    const { client } = await stagingClient(false);
    await expect(client.stageDsl({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null, write: "update" })).rejects.toThrow(
      /has not enabled adapter/,
    );
  });

  it("refuses to commit a staged document whose attestation lapsed, before any prompt", async () => {
    const { client, wallet } = await stagingClient(true);
    const stagedDocument = await client.stageDsl({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null, write: "update" });

    await expect(client.commitStagedDsl({ staged: { ...stagedDocument, attestationValidUntilUnixSeconds: Math.floor(Date.now() / 1000) - 1 } })).rejects.toThrow(/stage it again/);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });
});

describe("backend failures", () => {
  it("reports the signature before it carries the relay error", async () => {
    const progress: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/dsl/commit/stage")) return jsonResponse(makeStagedDslReply());
      progress.push("relay");
      return new Response("could not finish the Safe transaction", { status: 502 });
    }) as unknown as typeof fetch;
    const { client } = makeClient(buildFakeSafePublicClient(), fetchImpl);

    const error = await client
      .commitDslFromSafe({
        safe: SAFE,
        adapter: SAFE_ADAPTER,
        yaml: EMPTY_RULES_YAML,
        salt: SALT,
        parent: null,
        onSigned: () => progress.push("signed"),
      })
      .then(() => null, (caught: unknown) => caught);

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

    const error = await client.provisionWallet(EOA).then(() => null, (caught: unknown) => caught,);

    expect(error).toBeInstanceOf(BackendRequestError);
    expect((error as BackendRequestError).status).toBeNull();
    expect((error as Error).cause).toBeInstanceOf(TypeError);
  });
});

describe("recover request binding", () => {
  it("seals the requested wallet inside the recover frame", async () => {
    const engineKeyPair = await suite.kem.generateKeyPair();
    const engineEncKey = bytesToHex(
      new Uint8Array(await suite.kem.serializePublicKey(engineKeyPair.publicKey))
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
      buildFakeSafePublicClient({ engineEncKey }),
      fetchImpl
    );
    wallet.signMessage.mockResolvedValue(OWNER_SIG);

    await expect(client.recover({ aa: SAFE, eoa: EOA })).rejects.toThrow(
      "request captured"
    );
    expect(openedRequest).toMatchObject({ aa: SAFE, signature: OWNER_SIG });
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
      const exchange = await openRequestAndSealReply(keyPair.privateKey, body.sealed, dslSealInfo("anvil", SAFE), new TextEncoder().encode(refusal));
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
      .commitDslFromSafe({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null })
      .then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(NotificationEmailNotVerifiedError);
    expect(error).toBeInstanceOf(DslStageRefusedError);
    expect((error as NotificationEmailNotVerifiedError).status).toBe(422);
    expect((error as NotificationEmailNotVerifiedError).refusal).toBe(EMAIL_REFUSAL_MESSAGE);
  });

  it("throws every untyped staging refusal as a 422 carrying the engine's own reason", async () => {
    const { client } = await clientRefusedWith(emailRefusal(), 422);
    const error = await client
      .commitDslFromSafe({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null })
      .then(() => null, (caught: unknown) => caught);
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
    await client.commitDslFromSafe({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent }).catch(() => undefined);
    expect(bytesToHex(stagedFrames[0])).toBe(bytesToHex(dslStagePayload(SAFE_ADAPTER, SALT, EMPTY_RULES_YAML, parent)));
  });

  it("types a 409 stale-parent refusal with the chain's current document, before any owner prompt", async () => {
    const { json, currentHash, currentVersion } = vectors.dslStageRefusalStaleParent;
    const { client, wallet } = await clientRefusedWith(json, 409);
    const error = await client
      .commitDslFromSafe({ safe: SAFE, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null })
      .then(() => null, (caught: unknown) => caught);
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
      .then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(DslStaleParentError);
    expect((error as DslStaleParentError).current).toBeNull();
  });
});

describe("readDslCommitmentAt and readDslCommitmentAtBlock", () => {
  it("reads the registry at the block each one names, and maps an uncommitted wallet to null", async () => {
    const commitment = { hash: `0x${"5a".repeat(32)}` as Hex, version: 4 };
    const readBlocks: (bigint | undefined)[] = [];
    const publicClient: AnafiPublicClient = {
      ...buildFakeSafePublicClient(),
      getBlockNumber: vi.fn().mockResolvedValue(812n),
      readContract: vi.fn(async ({ functionName, args, blockNumber }) => {
        if (functionName !== "commitments") throw new Error(`unexpected read ${functionName}`);
        readBlocks.push(blockNumber);
        return args?.[0] === SAFE ? [commitment.hash, BigInt(commitment.version)] : [`0x${"00".repeat(32)}`, 0n];
      }) as unknown as AnafiPublicClient["readContract"],
    };
    const { client } = makeClient(publicClient, makeSpyRoutedFetch({}));
    await expect(client.readDslCommitmentAt(SAFE)).resolves.toEqual({ dsl: commitment, block: 812n });
    await expect(client.readDslCommitmentAt(EOA)).resolves.toEqual({ dsl: null, block: 812n });
    await expect(client.readDslCommitmentAtBlock(SAFE, 700n)).resolves.toEqual(commitment);
    await expect(client.readDslCommitmentAtBlock(EOA, 700n)).resolves.toBeNull();
    expect(readBlocks).toEqual([812n, 812n, 700n, 700n]);
  });
});

describe("readEngineSyncedHeight", () => {
  /** A client whose `GET /health/deep` answers `body` with `status`, or fails with `failure`. */
  function clientAnsweringHealth(answer: { status: number; body: unknown } | { failure: Error }) {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("http://backend/health/deep");
      expect(init?.method ?? "GET").toBe("GET");
      if ("failure" in answer) throw answer.failure;
      return new Response(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body), { status: answer.status });
    }) as unknown as typeof fetch;
    return makeClient(buildFakeSafePublicClient(), fetchImpl).client;
  }

  it("reads the engine's fold cursor from the deep health body", async () => {
    const client = clientAnsweringHealth({ status: 200, body: { status: "ok", engine: { reachable: true, synced_block_height: 4812 } } });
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
