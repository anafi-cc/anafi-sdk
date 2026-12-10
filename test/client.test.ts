import {
  bytesToHex,
  concatHex,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  createPublicClient,
  custom,
  decodeFunctionData,
  getAddress,
  hashTypedData,
  hexToBigInt,
  hexToNumber,
  HttpRequestError,
  InvalidInputRpcError,
  keccak256,
  numberToHex,
  pad,
  size,
  slice,
  toEventSelector,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  zeroAddress,
} from "viem";
import { CONFIDENTIAL_CALL_REQUEST_INFO } from "../src/channel";
import { dslSealInfo, suite, type SealedEnvelope } from "../src/seal";
import {
  ANAFI_ERC20_ALLOW_ADAPTER_ABI,
  ERC20_TRANSFER_EVENT_ABI,
  SAFE_ABI,
  SAFE_EXECUTION_SUCCESS_EVENT_ABI,
  SAFE_PROXY_FACTORY_ABI,
} from "../src/abi";
import { describe, expect, it, vi } from "vitest";
import { createAnafiClient, waitForRelayedTransaction, type AnafiClient, type AnafiPublicClient } from "../src/client";
import {
  buildErc20AllowClearCapsCalldata,
  buildErc20AllowCommitTransaction,
  buildErc20AllowSetBlockedCalldata,
  buildErc20AllowSetCapsCalldata,
  buildErc20ApproveCalldata,
  ERC20_ALLOW_SUBSCRIPTION_ATTESTATION_MARGIN_SECONDS,
  ERC20_ALLOW_UNLIMITED_ALLOWANCE,
  Erc20AllowNotLiveError,
  Erc20AllowNativeSwapTokenError,
  Erc20AllowSpentTokenUnnamedError,
  Erc20AllowStagedDocumentMismatchError,
  Erc20AllowSwapsNotServedError,
  Erc20AllowSwapSupportUnreadError,
  type Erc20AllowCommitStep,
  type Erc20AllowSubscriptionConfirmedStep,
  type Erc20AllowSubscriptionPlan,
  type Erc20AllowSubscriptionStep,
  type StagedErc20AllowDsl,
} from "../src/erc20Allow";
import {
  buildErc20TransferCalldata,
  ERC20_PAYMENT_TRANSFER_SCAN_MAX_BLOCKS,
  OwnerRequestCancelledError,
  type TransactionLog,
} from "../src/erc20Payment";
import {
  buildSafeEnableModuleLeg,
  predictSafeAddress,
  SAFE_OPERATION_CALL,
  safeSaltNonce,
  safeSetupInitializer,
  safeTxSigningHash,
  type SafeTransaction,
} from "../src/safe";
import { dslCommitment, dslStagePayload, DslStaleParentError } from "../src/dsl";
import { buildClaimGasCreditCalldata } from "../src/gasCredit";
import type { Erc20Token, Hex } from "../src/types";
import type { DelegationAdapters } from "../src/adapters";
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
const ERC20_ALLOW_ADAPTER = `0x${"23".repeat(20)}` as Hex;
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
/** Wallet answers to a transaction request that name no transaction, each with its title. */
const MALFORMED_WALLET_TX_HASH_ANSWERS: readonly (readonly [string, unknown])[] = [
  ["a short hash", "0x1234"],
  ["an array that holds a hash", [OWNER_TX_HASH]],
  ["a number", 7],
  ["an object that holds a hash", { hash: OWNER_TX_HASH }],
];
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
/** The topic of Safe's `ExecutionSuccess(bytes32 txHash, uint256 payment)`. */
const SAFE_EXECUTION_SUCCESS_TOPIC = toEventSelector("ExecutionSuccess(bytes32,uint256)");
/** What the sponsorship read answers when a test names no answer: fees off, so the backend pays for every owner operation. */
const FEES_OFF_SPONSORSHIP = { feesOn: false, sponsored: false };
/** The sponsorship read of an account with no sponsor while fees are on. */
const UNSPONSORED_WITH_FEES_ON = { "/sponsorship": { feesOn: true, sponsored: false } };
const USDC = `0x${"c1".repeat(20)}` as Hex;
const USDT0 = `0x${"c2".repeat(20)}` as Hex;
/** The chain's ERC-20 table that every test client gets. */
const ERC20_TABLE: readonly Erc20Token[] = [
  { symbol: "USDC", address: USDC },
  { symbol: "USDT0", address: USDT0 },
];

/** The error that viem raises when the ERC20Allow adapter has no `swapExecutor()`: an empty revert. */
const SWAP_EXECUTOR_REVERT = new ContractFunctionExecutionError(
  new ContractFunctionRevertedError({ abi: ANAFI_ERC20_ALLOW_ADAPTER_ABI, functionName: "swapExecutor", data: "0x" }),
  { abi: ANAFI_ERC20_ALLOW_ADAPTER_ABI, functionName: "swapExecutor", contractAddress: ERC20_ALLOW_ADAPTER },
);

/** Holds one async test dependency until the scenario explicitly releases it. */
function buildPromiseBarrier<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** An engine signature over another document than the one that a test staged. */
const OTHER_ENGINE_SIG = `0x${"56".repeat(65)}` as Hex;

/**
 * Makes the first chain read of `publicClient`, a tip read or a contract
 * read, run `mutate` before it answers: a caller that changes its input
 * object while an operation waits on the chain.
 */
function mutateAtFirstChainRead(publicClient: AnafiPublicClient, mutate: () => void): void {
  let mutated = false;
  const mutateOnce = () => {
    if (mutated) return;
    mutated = true;
    mutate();
  };
  const getBlockNumber = vi.mocked(publicClient.getBlockNumber);
  const answerTip = getBlockNumber.getMockImplementation();
  if (answerTip === undefined) throw new Error("the tip read of this public client has no implementation");
  getBlockNumber.mockImplementation((args) => {
    mutateOnce();
    return answerTip(args);
  });
  const readContract = vi.mocked(publicClient.readContract);
  const answerRead = readContract.getMockImplementation();
  if (answerRead === undefined) throw new Error("the contract read of this public client has no implementation");
  readContract.mockImplementation((args) => {
    mutateOnce();
    return answerRead(args);
  });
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
  /** What the Safe's `nonce()` answers, asked again at each read; 3 by default. */
  nonce?: bigint | (() => bigint);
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
    nonce = 3n,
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
      if (functionName === "nonce") return typeof nonce === "function" ? nonce() : nonce;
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
    receiptLogs?: TransactionLog[];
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

/** What this client's RPC answers for the hash that {@link buildFakeSafeRelay} relays. */
type FakeRelayedSafeExecReceipt =
  | "execution_success" // a receipt with the Safe's `ExecutionSuccess` over the relayed SafeTx, Safe 1.4.1 layout
  | "execution_success_1_3_0" // the same receipt in the Safe 1.3.0 layout
  | "reverted"
  | "no_safe_log"
  | "other_safe_tx" // a receipt whose `ExecutionSuccess` names another SafeTx
  | "other_address" // a receipt whose `ExecutionSuccess` comes from another contract
  | "none"; // no receipt

/** The Safe transaction that `execTransactionCalldata` carries, with the `nonce` the Safe signs it at. */
function relayedSafeTransaction(execTransactionCalldata: Hex, nonce: bigint): SafeTransaction {
  const { args } = decodeFunctionData({ abi: SAFE_ABI, data: execTransactionCalldata });
  const [to, value, data, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver] =
    args as unknown as readonly [Hex, bigint, Hex, number, bigint, bigint, bigint, Hex, Hex];
  return { to, value, data, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, nonce };
}

/**
 * A backend relay that answers each Safe execution with `txHash` and
 * `success: true`, and the receipt wait of this client's RPC. `route` records
 * the SafeTx hash of each relayed body at `nonce` in `safeTxHashes`. The wait
 * answers the receipt that `receipt` names for `txHash`, over the last
 * relayed Safe and SafeTx, and a successful receipt with no log for any other
 * hash, such as a relayed deploy's; each at `receiptBlock`.
 */
function buildFakeSafeRelay(
  options: { txHash?: Hex; nonce?: bigint; receipt?: FakeRelayedSafeExecReceipt; receiptBlock?: bigint } = {},
) {
  const txHash = options.txHash ?? ("0xabc" as Hex);
  const nonce = options.nonce ?? 3n;
  const receipt = options.receipt ?? "execution_success";
  const blockNumber = options.receiptBlock ?? RECEIPT_BLOCK;
  const relayedSafes: Hex[] = [];
  const safeTxHashes: Hex[] = [];
  const route = (body: Record<string, unknown>) => {
    const safe = body.account as Hex;
    relayedSafes.push(safe);
    safeTxHashes.push(
      safeTxSigningHash(safe, 31337, relayedSafeTransaction(body.execTransactionCalldata as Hex, nonce)),
    );
    return { txHash, success: true };
  };
  const waitForTransactionReceipt = vi.fn(async ({ hash }: { hash: Hex }) => {
    if (hash !== txHash) return { status: "success", logs: [], blockNumber };
    if (receipt === "none") throw new Error("receipt wait timed out");
    const safe = relayedSafes[relayedSafes.length - 1];
    const safeTxHash = safeTxHashes[safeTxHashes.length - 1];
    if (safe === undefined || safeTxHash === undefined) throw new Error(`no Safe execution was relayed as ${txHash}`);
    const payment = pad("0x00", { size: 32 });
    const executionSuccessLog = { address: safe, topics: [SAFE_EXECUTION_SUCCESS_TOPIC, safeTxHash], data: payment };
    switch (receipt) {
      case "execution_success":
        return { status: "success", logs: [executionSuccessLog], blockNumber };
      case "execution_success_1_3_0":
        return {
          status: "success",
          logs: [{ address: safe, topics: [SAFE_EXECUTION_SUCCESS_TOPIC], data: concatHex([safeTxHash, payment]) }],
          blockNumber,
        };
      case "reverted":
        return { status: "reverted", logs: [], blockNumber };
      case "no_safe_log":
        return { status: "success", logs: [], blockNumber };
      case "other_safe_tx":
        return {
          status: "success",
          logs: [{ ...executionSuccessLog, topics: [SAFE_EXECUTION_SUCCESS_TOPIC, `0x${"99".repeat(32)}`] }],
          blockNumber,
        };
      case "other_address":
        return { status: "success", logs: [{ ...executionSuccessLog, address: OTHER_ADAPTER }], blockNumber };
    }
  });
  return { route, waitForTransactionReceipt, safeTxHashes };
}

/**
 * A client whose backend relays each Safe execution through
 * {@link buildFakeSafeRelay} with `relayOptions`, and answers `routes`, over
 * `chain`: a fake Safe chain built from these options, or a given public
 * client. The relay's receipt wait replaces the public client's.
 */
function makeRelayedClient(
  chain: FakeSafeChainOptions | AnafiPublicClient = {},
  routes: Record<string, unknown> = {},
  relayOptions: Parameters<typeof buildFakeSafeRelay>[0] = {},
) {
  const relay = buildFakeSafeRelay(relayOptions);
  const chainClient = "readContract" in chain ? chain : buildFakeSafePublicClient(chain);
  const publicClient: AnafiPublicClient = {
    ...chainClient,
    waitForTransactionReceipt: relay.waitForTransactionReceipt,
  };
  const fetchImpl = makeSpyRoutedFetch({ "/safe/sponsor_exec": relay.route, ...routes });
  return { ...makeClient(publicClient, fetchImpl), publicClient, fetchImpl, relay };
}

function makeClient(
  publicClient: AnafiPublicClient,
  fetchImpl: typeof fetch,
  wallet = {
    signTypedData: vi.fn().mockResolvedValue(OWNER_SIG),
    signMessage: vi.fn(),
    sendTransaction: vi.fn().mockResolvedValue(OWNER_TX_HASH),
  },
  delegationAdapters: DelegationAdapters = { safe: SAFE_ADAPTER },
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
      delegationAdapters,
      native: "ETH",
      erc20s: ERC20_TABLE,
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

  it("rejects a relayed commit whose receipt reports a revert, whatever the relay answered", async () => {
    const { client } = makeRelayedClient(
      {},
      { "/dsl/commit/stage": makeStagedDslReply() },
      { txHash: "0xdead", receipt: "reverted" },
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
    ).rejects.toThrow("relayed Safe transaction 0xdead reverted");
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
    const { client, fetchImpl } = makeRelayedClient({ moduleEnabled: false });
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
      const { client, fetchImpl } = makeRelayedClient(buildFakePagedModulesPublicClient(PAGED_MODULES, release));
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

  /** The arm of a Safe refuses an adapter that is not the live Safe row, and the error names the kind. */
  it("armSafe still refuses an adapter that is not the live Safe row", async () => {
    const { client, wallet } = makeClient(
      buildFakeSafePublicClient({ liveAdapters: [OTHER_ADAPTER], moduleEnabled: false }),
      makeSpyRoutedFetch({}),
    );
    await expect(
      client.armSafe({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null }),
    ).rejects.toThrow(`${SAFE_ADAPTER} is not the live configured safe_module adapter`);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** The client classifier reads the registry and the code at the block that `options` names. */
  it("classifyErc20AllowAccount reads at the given block", async () => {
    const publicClient = buildFakeSafePublicClient({
      liveAdapters: [SAFE_ADAPTER, ERC20_ALLOW_ADAPTER],
      deployed: false,
    });
    const { client } = makeClient(publicClient, makeSpyRoutedFetch({}), undefined, {
      safe: SAFE_ADAPTER,
      erc20_allow: ERC20_ALLOW_ADAPTER,
    });
    await expect(client.classifyErc20AllowAccount(EOA, { block: 7n, deadline: Date.now() + 20_000 })).resolves.toBe(
      "no_code",
    );
    const readBlocks = [
      ...vi.mocked(publicClient.readContract).mock.calls.map(([call]) => call.blockNumber),
      ...vi.mocked(publicClient.getCode).mock.calls.map(([call]) => call.blockNumber),
    ];
    expect(readBlocks).toEqual([7n, 7n]);
  });

  /** A chain with no erc20_allow row answers at once: discovery on it costs no block read and no other read. */
  it("classifyErc20AllowAccount reads nothing when no erc20_allow row is configured", async () => {
    const publicClient = buildFakeSafePublicClient();
    const { client } = makeClient(publicClient, makeSpyRoutedFetch({}), undefined, { safe: SAFE_ADAPTER });
    await expect(client.classifyErc20AllowAccount(EOA)).resolves.toBe("leg_not_live");
    expect(publicClient.getBlockNumber).not.toHaveBeenCalled();
    expect(publicClient.readContract).not.toHaveBeenCalled();
    expect(publicClient.getCode).not.toHaveBeenCalled();
  });

  /** With no options the client reads the tip once, uncached, and pins every delegation read there. */
  it("readErc20AllowDelegation reads at the uncached tip without options", async () => {
    const publicClient = buildFakeSafePublicClient();
    vi.mocked(publicClient.readContract).mockImplementation(async ({ functionName }) => {
      if (functionName === "isBlocked") return false;
      if (functionName === "allowance") return 5n;
      if (functionName === "capOf") return [false, 0n, 0, 0n];
      throw new Error(`unexpected read ${functionName}`);
    });
    const { client } = makeClient(publicClient, makeSpyRoutedFetch({}), undefined, {
      safe: SAFE_ADAPTER,
      erc20_allow: ERC20_ALLOW_ADAPTER,
    });
    const token = `0x${"36".repeat(20)}` as Hex;
    await expect(
      client.readErc20AllowDelegation({ account: EOA, adapter: ERC20_ALLOW_ADAPTER, tokens: [token] }),
    ).resolves.toEqual({
      blocked: false,
      tokens: [{ token, allowance: 5n, cap: null }],
      block: 10n,
    });
    expect(vi.mocked(publicClient.getBlockNumber).mock.calls).toEqual([[{ cacheTime: 0 }]]);
    expect(vi.mocked(publicClient.readContract).mock.calls.map(([call]) => call.blockNumber)).toEqual([10n, 10n, 10n]);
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
   * and when it returns, so a test can pin that a write resolved after it. Once
   * released it answers `answer({ hash })`.
   */
  function buildHeldReceiptWait(answer: (args: { hash: Hex }) => Promise<unknown>) {
    const receipt = buildPromiseBarrier<void>();
    const events: string[] = [];
    const waitForTransactionReceipt = vi.fn(async ({ hash }: { hash: Hex }) => {
      events.push(`receipt of ${hash} asked`);
      await receipt.promise;
      events.push("receipt returned");
      return answer({ hash });
    });
    return { waitForTransactionReceipt, events, release: () => receipt.release() };
  }

  it("resolves a relayed Safe write only after this client's RPC returns its receipt", async () => {
    const relay = buildFakeSafeRelay();
    const held = buildHeldReceiptWait(relay.waitForTransactionReceipt);
    const publicClient = {
      ...buildFakeSafePublicClient({ moduleEnabled: false }),
      waitForTransactionReceipt: held.waitForTransactionReceipt,
    };
    const { client } = makeClient(publicClient, makeSpyRoutedFetch({ "/safe/sponsor_exec": relay.route }));
    const enabling = client.enableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER }).then((result) => {
      held.events.push("write resolved");
      return result;
    });

    await vi.waitFor(() => expect(held.waitForTransactionReceipt).toHaveBeenCalled());
    held.release();
    await expect(enabling).resolves.toEqual({ txHash: "0xabc", success: true, confirmedBlock: RECEIPT_BLOCK });
    expect(held.events).toEqual(["receipt of 0xabc asked", "receipt returned", "write resolved"]);
  });

  it("rejects a relayed Safe write whose receipt reports a revert", async () => {
    const { client } = makeRelayedClient({ moduleEnabled: false }, {}, { receipt: "reverted" });
    await expect(client.enableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).rejects.toThrow(
      "relayed Safe transaction 0xabc reverted",
    );
  });

  it("rejects a relayed hash whose receipt holds no ExecutionSuccess of the Safe", async () => {
    const { client } = makeRelayedClient({ moduleEnabled: false }, {}, { receipt: "no_safe_log" });
    await expect(client.enableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).rejects.toThrow(
      /did not execute Safe transaction/,
    );
  });

  it("rejects an ExecutionSuccess of the Safe over another SafeTx", async () => {
    const { client } = makeRelayedClient({ moduleEnabled: false }, {}, { receipt: "other_safe_tx" });
    await expect(client.enableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).rejects.toThrow(
      /did not execute Safe transaction/,
    );
  });

  it("rejects an ExecutionSuccess over the right SafeTx from another contract", async () => {
    const { client } = makeRelayedClient({ moduleEnabled: false }, {}, { receipt: "other_address" });
    await expect(client.enableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).rejects.toThrow(
      /did not execute Safe transaction/,
    );
  });

  it.each(["execution_success", "execution_success_1_3_0"] as const)(
    "reads the SafeTx hash of a %s ExecutionSuccess",
    async (receipt) => {
      const { client, wallet, relay } = makeRelayedClient({}, {}, { receipt });
      await expect(client.disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).resolves.toEqual({
        txHash: "0xabc",
        success: true,
        confirmedBlock: RECEIPT_BLOCK,
      });
      // The log names the SafeTx of the posted calldata, and the owner signed that same SafeTx.
      expect(wallet.signTypedData).toHaveBeenCalledOnce();
      expect(relay.safeTxHashes).toEqual([hashTypedData(wallet.signTypedData.mock.calls[0][0])]);
    },
  );

  /**
   * A log of `safe`'s `ExecutionSuccess` over `safeTxHash` at `blockNumber`, in
   * viem's `getLogs` form, in the Safe 1.4.1 layout (the hash in `topics[1]`)
   * or the Safe 1.3.0 layout (the hash in the first word of `data`).
   */
  function buildScannedExecutionSuccessLog(safe: Hex, safeTxHash: Hex, layout: "1.4.1" | "1.3.0", blockNumber: bigint) {
    const payment = pad("0x00", { size: 32 });
    const placement =
      layout === "1.4.1"
        ? { topics: [SAFE_EXECUTION_SUCCESS_TOPIC, safeTxHash], data: payment }
        : { topics: [SAFE_EXECUTION_SUCCESS_TOPIC], data: concatHex([safeTxHash, payment]) };
    const transactionHash = `0x${"5e".repeat(32)}`;
    return { address: safe, ...placement, transactionHash, blockNumber, logIndex: 0, removed: false };
  }

  /**
   * A client whose relay answers each Safe execution as `0xdead`, a hash for
   * which this client's RPC returns no receipt. The uncached tip is 10 until
   * the relay request and 14 after it, and the request runs `onRelayRequest`.
   * `getLogs` answers `scanLogs` over the last relayed SafeTx hash; with
   * `scanLogs` of `null` the public client has no `getLogs`.
   */
  function makeNoReceiptRelayedClient(options: {
    scanLogs: ((safeTxHash: Hex) => Promise<unknown[]>) | null;
    chain?: FakeSafeChainOptions;
    routes?: Record<string, unknown>;
    onRelayRequest?: () => void;
  }) {
    const relay = buildFakeSafeRelay({ txHash: "0xdead", receipt: "none" });
    let tip = 10n;
    const { scanLogs } = options;
    const getLogs = vi.fn(async (_args: unknown) => {
      const safeTxHash = relay.safeTxHashes[relay.safeTxHashes.length - 1];
      if (scanLogs === null || safeTxHash === undefined) throw new Error("no Safe execution was relayed");
      return scanLogs(safeTxHash);
    });
    const publicClient: AnafiPublicClient = {
      ...buildFakeSafePublicClient(options.chain),
      getBlockNumber: vi.fn(async () => tip),
      waitForTransactionReceipt: relay.waitForTransactionReceipt,
      ...(scanLogs === null ? {} : { getLogs }),
    };
    const fetchImpl = makeSpyRoutedFetch({
      "/safe/sponsor_exec": (body: Record<string, unknown>) => {
        tip = 14n;
        options.onRelayRequest?.();
        return relay.route(body);
      },
      ...options.routes,
    });
    return { ...makeClient(publicClient, fetchImpl), publicClient, getLogs, relay };
  }

  /** Runs `body` with the expected warning of a missing receipt silenced. */
  async function withReceiptWarningSilenced(body: () => Promise<void>): Promise<void> {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await body();
    } finally {
      warn.mockRestore();
    }
  }

  it.each(["1.4.1", "1.3.0"] as const)(
    "proves a relayed commit with no receipt by the Safe's %s ExecutionSuccess log over its SafeTx",
    async (layout) => {
      const { client, publicClient, getLogs } = makeNoReceiptRelayedClient({
        scanLogs: async (safeTxHash) => [
          buildScannedExecutionSuccessLog(SAFE, `0x${"99".repeat(32)}`, layout, 11n),
          buildScannedExecutionSuccessLog(SAFE, safeTxHash, layout, 12n),
        ],
        routes: { "/dsl/commit/stage": makeStagedDslReply() },
      });
      await withReceiptWarningSilenced(async () => {
        await expect(
          client.commitDslFromSafe({
            safe: SAFE,
            eoa: EOA,
            adapter: SAFE_ADAPTER,
            yaml: EMPTY_RULES_YAML,
            salt: SALT,
            parent: null,
          }),
        ).resolves.toEqual({ txHash: "0xdead", kind: "committed", confirmedBlock: 12n });
      });
      // The scan starts at the tip read before the relay request, 10, and ends at the uncached tip after the wait.
      expect(getLogs.mock.calls).toEqual([
        [{ address: SAFE, event: SAFE_EXECUTION_SUCCESS_EVENT_ABI, fromBlock: 10n, toBlock: 14n }],
      ]);
      expect(publicClient.getBlockNumber).toHaveBeenLastCalledWith({ cacheTime: 0 });
    },
  );

  it("rejects a relayed write with no receipt when another SafeTx moved the Safe's nonce", async () => {
    let nonce = 3n;
    const { client, relay } = makeNoReceiptRelayedClient({
      scanLogs: async () => [buildScannedExecutionSuccessLog(SAFE, `0x${"99".repeat(32)}`, "1.4.1", 12n)],
      chain: { nonce: () => nonce },
      onRelayRequest: () => {
        nonce = 4n;
      },
    });
    await withReceiptWarningSilenced(async () => {
      const disabling = client.disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER });
      await expect(disabling).rejects.toThrow(/no ExecutionSuccess log of it was found from block 10 on/);
      await expect(disabling).rejects.toThrow(
        `the outcome of relayed transaction 0xdead for Safe transaction ${relay.safeTxHashes[0]} of Safe ${SAFE} is unconfirmed`,
      );
    });
  });

  it("rejects a relayed write with no receipt when the Safe has not executed it", async () => {
    const { client } = makeNoReceiptRelayedClient({ scanLogs: async () => [] });
    await withReceiptWarningSilenced(async () => {
      await expect(client.disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER })).rejects.toThrow(
        /is unconfirmed: .* no ExecutionSuccess log of it was found from block 10 on/,
      );
    });
  });

  it.each([
    ["has no log query", null, /the read of its ExecutionSuccess log failed: this public client cannot read logs/],
    [
      "fails the log query",
      async () => {
        throw new Error("eth_getLogs refused");
      },
      /the read of its ExecutionSuccess log failed: eth_getLogs refused/,
    ],
  ] as const)(
    "rejects a relayed write with no receipt as unconfirmed when the public client %s",
    async (_, scanLogs, error) => {
      const { client } = makeNoReceiptRelayedClient({ scanLogs });
      await withReceiptWarningSilenced(async () => {
        const disabling = client.disableSafeModule({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER });
        await expect(disabling).rejects.toThrow(
          /relayed transaction 0xdead for Safe transaction 0x[0-9a-f]{64} .* is unconfirmed/,
        );
        await expect(disabling).rejects.toThrow(error);
      });
    },
  );

  it("waits out an RPC whose nodes know the mined relayed transaction before they serve its receipt", async () => {
    // A load-balanced RPC: one node already has the transaction in block
    // `minedBlock`, another serves the receipt only from the 4th ask on, and
    // the reported tip trails the block and then moves on.
    const relayedTxHash = `0x${"2a".repeat(32)}` as Hex;
    const minedBlock = 0x49284cen;
    const minedBlockHash = `0x${"b1".repeat(32)}` as Hex;
    const executor = `0x${"63".repeat(20)}` as Hex;
    const minedTransaction = {
      hash: relayedTxHash,
      blockHash: minedBlockHash,
      blockNumber: numberToHex(minedBlock),
      transactionIndex: "0x1",
      from: executor,
      to: SAFE,
      nonce: "0x1067",
      value: "0x0",
      input: "0x",
      gas: "0x16097",
      maxFeePerGas: "0x2625a01",
      maxPriorityFeePerGas: "0x1",
      type: "0x2",
      chainId: "0xc4",
      v: "0x0",
      r: `0x${"01".repeat(32)}`,
      s: `0x${"02".repeat(32)}`,
    };
    let receiptAsks = 0;
    let tip = minedBlock - 1n;
    const publicClient = createPublicClient({
      pollingInterval: 5,
      transport: custom({
        async request({ method }: { method: string }) {
          switch (method) {
            case "eth_blockNumber":
              return numberToHex(tip++);
            case "eth_getTransactionByHash":
              return minedTransaction;
            case "eth_getBlockByNumber":
              return {
                number: numberToHex(minedBlock),
                hash: minedBlockHash,
                parentHash: `0x${"b0".repeat(32)}`,
                timestamp: "0x6923a0e8",
                transactions: [minedTransaction],
              };
            case "eth_getTransactionReceipt":
              receiptAsks += 1;
              if (receiptAsks < 4) return null;
              return {
                transactionHash: relayedTxHash,
                blockHash: minedBlockHash,
                blockNumber: numberToHex(minedBlock),
                transactionIndex: "0x1",
                from: executor,
                to: SAFE,
                status: "0x1",
                logs: [],
                gasUsed: "0x10000",
                cumulativeGasUsed: "0x10000",
                effectiveGasPrice: "0x1",
                type: "0x2",
                contractAddress: null,
              };
            default:
              throw new Error(`unexpected RPC method ${method}`);
          }
        },
      }),
    });
    // Silences the warning a lost receipt logs; the contract is the block below.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(waitForRelayedTransaction(publicClient, relayedTxHash)).resolves.toBe(minedBlock);
    } finally {
      warn.mockRestore();
    }
  });

  it("resolves a deployment only after this client's RPC returns its receipt, and waits for no Safe that already existed", async () => {
    const deployHash = `0x${"d0".repeat(32)}` as Hex;
    const held = buildHeldReceiptWait(async () => ({ status: "success", blockNumber: RECEIPT_BLOCK }));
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
  /** The engine's sealed findings, byte for byte in the wire form that the engine's own tests freeze. */
  const SEALED_FINDINGS = `{"warnings":[{"check":"unused_variable","rule":null,"message":"variable 'x' is never used"},{"check":"self_send","rule":"pay","message":"rule 'pay': pays this wallet itself"}]}`;

  /** A backend whose engine stages every document with `SEALED_FINDINGS` sealed to the pusher, and whose relay lands every Safe call. */
  async function stagingClient(moduleEnabled: boolean) {
    const keyPair = await suite.kem.generateKeyPair();
    const engineEncKey = bytesToHex(new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey))) as Hex;
    const relayed: Record<string, unknown>[] = [];
    const relay = buildFakeSafeRelay();
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/sponsorship")) return jsonResponse(FEES_OFF_SPONSORSHIP);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (url.endsWith("/dsl/commit/stage")) {
        const findings = new TextEncoder().encode(SEALED_FINDINGS);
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
        return jsonResponse(relay.route(body));
      }
      throw new Error(`unrouted fetch ${url}`);
    }) as unknown as typeof fetch;
    const publicClient: AnafiPublicClient = {
      ...buildFakeSafePublicClient({ moduleEnabled, engineEncKey }),
      waitForTransactionReceipt: relay.waitForTransactionReceipt,
    };
    return { ...makeClient(publicClient, fetchImpl), relayed };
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

    expect(stagedDocument.warnings).toEqual([
      { check: "unused_variable", rule: null, message: "variable 'x' is never used" },
      { check: "self_send", rule: "pay", message: "rule 'pay': pays this wallet itself" },
    ]);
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

  /** The arm of a Safe stays one owner-signed Safe transaction: one typed-data prompt and no plain transaction. */
  it("armSafe still raises exactly one Safe prompt", async () => {
    const { client, wallet, relayed } = await stagingClient(false);

    await expect(
      client.armSafe({ safe: SAFE, eoa: EOA, adapter: SAFE_ADAPTER, yaml: EMPTY_RULES_YAML, salt: SALT, parent: null }),
    ).resolves.toMatchObject({ kind: "committed" });

    expect(wallet.signTypedData).toHaveBeenCalledOnce();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(relayedSafeCallTarget(relayed)).toBe(MULTI_SEND);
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
    const relay = buildFakeSafeRelay({ receiptBlock: provisionBlock });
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
      waitForTransactionReceipt: relay.waitForTransactionReceipt,
    };
    const fetchImpl = makeSpyRoutedFetch({
      "/api/wallets/provision": () => {
        deployed = true;
        return { aa: PREDICTED_SAFE, accountKind: "safe_module", kind: "deployed", txHash: `0x${"d0".repeat(32)}` };
      },
      "/dsl/commit/stage": makeStagedDslReply(),
      "/safe/sponsor_exec": relay.route,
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
      const reading = behind.isWalletDeployed(SAFE, { ...pinned, targetHasCode: true });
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
    const { client, wallet, fetchImpl } = makeRelayedClient({}, { "/sponsorship": { feesOn: true, sponsored: true } });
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

  it("sends an ownerSent Safe call of a sponsored account from the owner's EOA, with no sponsorship read and no relay", async () => {
    const fetchImpl = makeSpyRoutedFetch({
      "/sponsorship": { feesOn: true, sponsored: true },
      "/safe/sponsor_exec": { txHash: "0xabc", success: true },
    });
    const { client, wallet } = makeClient(buildOwnerSentPublicClient(), fetchImpl);
    const claim = buildClaimGasCreditCalldata(zeroAddress, SAFE);
    await expect(
      client.executeSafeOwnerCalls({
        safe: SAFE,
        eoa: EOA,
        legs: [{ target: SAFE_ADAPTER, calldata: claim }],
        ownerSent: true,
      }),
    ).resolves.toEqual({ txHash: OWNER_TX_HASH, success: true, confirmedBlock: RECEIPT_BLOCK });
    const sent = ownerSentExecTransaction(wallet);
    expect([sent.account, sent.to, sent.innerCalldata]).toEqual([EOA, SAFE, claim]);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(vi.mocked(fetchImpl).mock.calls).toEqual([]);
  });

  it("reads an ExecutionFailure of the Safe in the owner's receipt as an inner revert", async () => {
    const fetchImpl = makeSpyRoutedFetch({ ...UNSPONSORED_WITH_FEES_ON, "/dsl/commit/stage": makeStagedDslReply() });
    const { client } = makeClient(
      buildOwnerSentPublicClient({
        receiptLogs: [{ address: SAFE, topics: [SAFE_EXECUTION_FAILURE_TOPIC], data: "0x" }],
      }),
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

describe("ERC20Allow owner operations", () => {
  const PAYEE = '"0x1111111111111111111111111111111111111111"';
  /** Contract code that is not an EIP-7702 pointer. */
  const CONTRACT_CODE = "0x6080604052" as Hex;
  const STAGE_URL = `http://backend/api/wallets/${EOA}/dsl/commit/stage`;

  /** A one-rule document that sends `sendValue` on each incoming transfer, with `feeToken` as its `fees_method` unless it is `null`. */
  function erc20AllowDocument(sendValue: string, feeToken: string | null): string {
    const global = feeToken === null ? "" : `global:\n  fees_method:\n    type: fixed_token\n    token: ${feeToken}\n`;
    return `${global}rules:\n  pay_out:\n    trigger:\n      type: incoming_tx\n    actions:\n      - type: send_one\n        to: ${PAYEE}\n        value: "${sendValue}"\n`;
  }
  /** A document that sends USDT0 and pays its fee in USDC. */
  const USDT0_SEND_USDC_FEE = erc20AllowDocument("10 USDT0", "USDC");
  /** A one-rule document `trade` that swaps `input` for `output` on each incoming transfer of any token, and pays its fee in USDC. */
  function swapDocument(input: string, output: string): string {
    return `global:\n  fees_method: {type: fixed_token, token: USDC}\nrules:\n  trade:\n    trigger: {type: incoming_tx}\n    actions:\n      - {type: exchange, in: "${input}", out: ${output}}\n`;
  }

  /** What a test may change about the chain of an ERC20Allow account. */
  interface FakeErc20AllowChainOptions {
    /** The code at the account; none by default. */
    accountCode?: Hex;
    /** What `isBlocked(account)` answers; false by default. */
    blocked?: boolean;
    /** The allowance of each token to the adapter; 0 for a token with no entry. A test may change it between two calls. */
    allowances?: Map<Hex, bigint>;
    /** The `capOf` answer of each token; no cap for a token with no entry. */
    caps?: Map<Hex, [boolean, bigint, number, bigint]>;
    /** What `swapExecutor()` answers, or the error its read throws; a non-zero executor by default. */
    swapExecutor?: Hex | Error;
  }

  /** The executor that the adapter of {@link buildFakeErc20AllowPublicClient} answers by default. */
  const SWAP_EXECUTOR = `0x${"24".repeat(20)}` as Hex;

  /**
   * A chain that lists both adapters, where the account, its block switch,
   * its allowances and its caps are as `options` set them. Its tip moves one
   * block at each uncached `getBlockNumber`, from 10, so two tip reads in one
   * operation give two blocks; `readBlocks` lists the block of each read of
   * the registry list, the delegation and the code, in call order.
   */
  function buildFakeErc20AllowPublicClient(
    options: FakeErc20AllowChainOptions = {},
  ): AnafiPublicClient & { readBlocks: (bigint | undefined)[] } {
    const {
      accountCode,
      blocked = false,
      allowances = new Map<Hex, bigint>(),
      caps = new Map<Hex, [boolean, bigint, number, bigint]>(),
      swapExecutor = SWAP_EXECUTOR,
    } = options;
    const readBlocks: (bigint | undefined)[] = [];
    let tip = 9n;
    return {
      ...buildFakeSafePublicClient(),
      readBlocks,
      getBlockNumber: vi.fn(async () => {
        tip += 1n;
        return tip;
      }),
      readContract: vi.fn(async ({ address, functionName, args, blockNumber }) => {
        if (functionName === "engineEncKey") return `0x${"11".repeat(32)}`;
        readBlocks.push(blockNumber);
        if (functionName === "delegationAdapters") return [SAFE_ADAPTER, ERC20_ALLOW_ADAPTER];
        if (functionName === "isBlocked") return blocked;
        if (functionName === "allowance") return allowances.get(address) ?? 0n;
        if (functionName === "capOf") return caps.get(args?.[1] as Hex) ?? [false, 0n, 0, 0n];
        if (functionName === "swapExecutor" && address === ERC20_ALLOW_ADAPTER) {
          if (swapExecutor instanceof Error) throw swapExecutor;
          return swapExecutor;
        }
        throw new Error(`unexpected read ${address}.${functionName}`);
      }),
      getCode: vi.fn(async ({ blockNumber }: { blockNumber?: bigint }) => {
        readBlocks.push(blockNumber);
        return accountCode;
      }),
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", logs: [], blockNumber: RECEIPT_BLOCK }),
    };
  }

  /** A wallet that logs each transaction prompt into `events` as `send <to>`, and answers it with {@link OWNER_TX_HASH}. */
  function buildLoggingWallet(events: string[]) {
    return {
      signTypedData: vi.fn().mockResolvedValue(OWNER_SIG),
      signMessage: vi.fn(),
      sendTransaction: vi.fn(async ({ to }: { account: Hex; to: Hex; data: Hex }) => {
        events.push(`send ${to}`);
        return OWNER_TX_HASH;
      }),
    };
  }

  /** A client with both adapters configured over the chain of `chain`, whose engine stages `stagedYaml` when it is given. */
  function makeErc20AllowClient(chain: FakeErc20AllowChainOptions = {}, stagedYaml?: string, events: string[] = []) {
    const routes =
      stagedYaml === undefined
        ? {}
        : {
            "/dsl/commit/stage": {
              adapter: ERC20_ALLOW_ADAPTER,
              commitment: dslCommitment(SALT, stagedYaml),
              engineSig: ENGINE_SIG,
              dslVersion: 1,
              attestationValidUntil: Math.floor(Date.now() / 1000) + 600,
            },
          };
    const fetchImpl = makeSpyRoutedFetch(routes);
    const publicClient = buildFakeErc20AllowPublicClient(chain);
    const { client, wallet } = makeClient(publicClient, fetchImpl, buildLoggingWallet(events), {
      safe: SAFE_ADAPTER,
      erc20_allow: ERC20_ALLOW_ADAPTER,
    });
    return { client, wallet, fetchImpl, publicClient };
  }

  /** The stage parameters of `yaml` for {@link EOA}, built on no document. */
  function stageParams(yaml: string, adapter: Hex = ERC20_ALLOW_ADAPTER) {
    return { account: EOA, adapter, yaml, salt: SALT, parent: null };
  }

  /** The URLs that `fetchImpl` was called with, in order. */
  function fetchedUrls(fetchImpl: typeof fetch): string[] {
    return vi.mocked(fetchImpl).mock.calls.map(([url]) => String(url));
  }

  /** The functions that `publicClient` was asked to read, in order. */
  function readFunctionNames(publicClient: AnafiPublicClient): string[] {
    return vi.mocked(publicClient.readContract).mock.calls.map(([call]) => call.functionName);
  }

  /** The rejection of `operation`, so a test can read its class and its fields. */
  async function rejectionOf(operation: Promise<unknown>): Promise<unknown> {
    return operation.then(
      () => {
        throw new Error("the operation resolved");
      },
      (error: unknown) => error,
    );
  }

  /** Every operation of this kind, with the adapter it names. */
  const ERC20_ALLOW_OPERATIONS = {
    stageErc20AllowDsl: (client: AnafiClient, adapter: Hex) =>
      client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE, adapter)),
    commitStagedErc20AllowDsl: (client: AnafiClient, adapter: Hex) => {
      const staged: StagedErc20AllowDsl = {
        account: EOA,
        adapter,
        yaml: USDT0_SEND_USDC_FEE,
        salt: SALT,
        commitment: dslCommitment(SALT, USDT0_SEND_USDC_FEE),
        engineSig: ENGINE_SIG,
        attestationValidUntilUnixSeconds: Math.floor(Date.now() / 1000) + 600,
        warnings: [],
        tokens: [
          { symbol: "USDT0", address: USDT0 },
          { symbol: "USDC", address: USDC },
        ],
        approvals: [],
      };
      return client.commitStagedErc20AllowDsl({ staged });
    },
    setErc20AllowBlocked: (client: AnafiClient, adapter: Hex) =>
      client.setErc20AllowBlocked({ account: EOA, adapter, blocked: true }),
    setErc20AllowCaps: (client: AnafiClient, adapter: Hex) =>
      client.setErc20AllowCaps({ account: EOA, adapter, entries: [{ token: USDC, limit: 1n, periodSeconds: 3600 }] }),
    clearErc20AllowCaps: (client: AnafiClient, adapter: Hex) =>
      client.clearErc20AllowCaps({ account: EOA, adapter, tokens: [USDC] }),
    approveErc20AllowTokens: (client: AnafiClient, adapter: Hex) =>
      client.approveErc20AllowTokens({ account: EOA, adapter, tokens: [USDC] }),
    revokeErc20Allowances: (client: AnafiClient, adapter: Hex) =>
      client.revokeErc20Allowances({ account: EOA, adapter }),
  };

  /** Each operation refuses an adapter that is not this chain's `erc20_allow` row, before any read, request or prompt. */
  it.each(Object.keys(ERC20_ALLOW_OPERATIONS) as (keyof typeof ERC20_ALLOW_OPERATIONS)[])(
    "%s refuses an adapter that is not the configured erc20_allow row",
    async (operation) => {
      const { client, wallet, fetchImpl } = makeErc20AllowClient(
        { allowances: new Map([[USDC, 5n]]) },
        USDT0_SEND_USDC_FEE,
      );
      await expect(ERC20_ALLOW_OPERATIONS[operation](client, SAFE_ADAPTER)).rejects.toThrow(
        `${SAFE_ADAPTER} is not this chain's configured ERC20Allow adapter`,
      );
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(wallet.sendTransaction).not.toHaveBeenCalled();
    },
  );

  /** A send of the bare trigger value under a trigger with no range names no token, so the stage refuses it with the rule. */
  it("stageErc20AllowDsl refuses a send whose token the document does not name", async () => {
    const { client, fetchImpl } = makeErc20AllowClient({}, USDT0_SEND_USDC_FEE);
    const error = await rejectionOf(
      client.stageErc20AllowDsl(stageParams(erc20AllowDocument("trigger.value", "USDC"))),
    );
    expect(error).toBeInstanceOf(Erc20AllowSpentTokenUnnamedError);
    expect(error).toMatchObject({ rule: "pay_out" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  /** The bare trigger value under a trigger with no range names no sold token, so the stage refuses the swap before any read. */
  it("stageErc20AllowDsl refuses an unnamed sold token before reads or requests", async () => {
    const { client, wallet, fetchImpl, publicClient } = makeErc20AllowClient({}, USDT0_SEND_USDC_FEE);
    const error = await rejectionOf(client.stageErc20AllowDsl(stageParams(swapDocument("trigger.value", "WBTC"))));
    expect(error).toBeInstanceOf(Erc20AllowSpentTokenUnnamedError);
    expect(error).toMatchObject({ rule: "trade" });
    expect(publicClient.getBlockNumber).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** The adapter cannot pull the native coin and the wallet cannot receive it from a swap on this leg. */
  it.each([
    ["1 ETH", "WBTC", "sold"],
    ["1 USDC", "ETH", "bought"],
  ] as const)(
    "stageErc20AllowDsl refuses %s for %s: the native coin as the %s swap token",
    async (input, output, side) => {
      const { client, wallet, fetchImpl, publicClient } = makeErc20AllowClient({}, USDT0_SEND_USDC_FEE);
      const error = await rejectionOf(client.stageErc20AllowDsl(stageParams(swapDocument(input, output))));
      expect(error).toBeInstanceOf(Erc20AllowNativeSwapTokenError);
      expect(error).toMatchObject({ rule: "trade", side, token: "ETH" });
      expect(publicClient.getBlockNumber).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(wallet.sendTransaction).not.toHaveBeenCalled();
    },
  );

  /** The stage names the cause that the shared decision answers: a later sold native coin before an earlier bought one. */
  it("stageErc20AllowDsl refuses a later swap that sells the native coin before an earlier one that buys it", async () => {
    const yaml = `global:
  fees_method: {type: fixed_token, token: USDC}
rules:
  buy_native:
    trigger: {type: incoming_tx}
    actions:
      - {type: exchange, in: "1 USDC", out: ETH}
  sell_native:
    trigger: {type: incoming_tx}
    actions:
      - {type: exchange, in: "1 ETH", out: USDT0}
`;
    const { client, fetchImpl } = makeErc20AllowClient({}, USDT0_SEND_USDC_FEE);
    const error = await rejectionOf(client.stageErc20AllowDsl(stageParams(yaml)));
    expect(error).toBeInstanceOf(Erc20AllowNativeSwapTokenError);
    expect(error).toMatchObject({ rule: "sell_native", side: "sold", token: "ETH" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  /** A bought token must be an ERC-20 of the chain's table: a symbol the SDK does not know, or a known one with no row, is refused. */
  it.each([
    ["DOGE", "rule trade buys a token that the SDK does not know"],
    ["WBTC", "rule trade buys WBTC, which has no ERC-20 contract on this chain"],
  ])("stageErc20AllowDsl refuses a swap that buys %s before reads or requests", async (output, message) => {
    const { client, fetchImpl, publicClient } = makeErc20AllowClient({}, USDT0_SEND_USDC_FEE);
    await expect(client.stageErc20AllowDsl(stageParams(swapDocument("1 USDT0", output)))).rejects.toThrow(message);
    expect(publicClient.getBlockNumber).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  /** tokens(D) of a swap holds its sold token and the fee token; the bought token, here also the fee token, needs an approval as the fee token. */
  it("stageErc20AllowDsl stages a swap of two ERC-20 tokens with the sold token in tokens(D)", async () => {
    const yaml = swapDocument("1 USDT0", "USDC");
    const { client, wallet, publicClient } = makeErc20AllowClient({ allowances: new Map([[USDT0, 5n]]) }, yaml);
    const staged = await client.stageErc20AllowDsl(stageParams(yaml));
    expect(staged.tokens).toEqual([
      { symbol: "USDT0", address: USDT0 },
      { symbol: "USDC", address: USDC },
    ]);
    expect(staged.approvals).toEqual([{ symbol: "USDC", address: USDC }]);
    expect(readFunctionNames(publicClient).filter((name) => name === "swapExecutor")).toHaveLength(1);
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** An adapter that answers no executor, or reverts because it has no such function, runs no swap: no stage request and no prompt. */
  it.each([
    ["the zero executor", zeroAddress],
    ["a reverted read", SWAP_EXECUTOR_REVERT],
  ] as const)("stageErc20AllowDsl refuses a swap on %s before the stage request", async (_, swapExecutor) => {
    const yaml = swapDocument("1 USDT0", "USDC");
    const { client, wallet, fetchImpl } = makeErc20AllowClient({ swapExecutor }, yaml);
    const error = await rejectionOf(client.stageErc20AllowDsl(stageParams(yaml)));
    expect(error).toBeInstanceOf(Erc20AllowSwapsNotServedError);
    expect(error).toMatchObject({ rule: "trade", adapter: ERC20_ALLOW_ADAPTER });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  /** A read that fails for another reason is never taken as an answer: the stage stops, with no request and no prompt. */
  it("stageErc20AllowDsl stops a swap when the read of the swap executor fails", async () => {
    const yaml = swapDocument("1 USDT0", "USDC");
    const swapExecutor = new HttpRequestError({ url: "http://node.invalid", details: "fetch failed" });
    const { client, wallet, fetchImpl } = makeErc20AllowClient({ swapExecutor }, yaml);
    const error = await rejectionOf(client.stageErc20AllowDsl(stageParams(yaml)));
    expect(error).toBeInstanceOf(Erc20AllowSwapSupportUnreadError);
    expect(error).toMatchObject({ adapter: ERC20_ALLOW_ADAPTER });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });

  /** A document with no swap stages as before, with no read of the swap executor, also on an adapter that runs no swap. */
  it("stageErc20AllowDsl stages a send-only document without a read of the swap executor", async () => {
    const { client, fetchImpl, publicClient } = makeErc20AllowClient(
      { allowances: new Map([[USDT0, 5n]]), swapExecutor: zeroAddress },
      USDT0_SEND_USDC_FEE,
    );
    await client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE));
    expect(readFunctionNames(publicClient)).not.toContain("swapExecutor");
    expect(fetchedUrls(fetchImpl)).toEqual([STAGE_URL]);
  });

  /** The client reads the swap support of this chain's configured adapter, and a chain with no such row has none. */
  it("readErc20AllowSwapSupport reads the configured adapter, and answers not_served with no row", async () => {
    const { client, publicClient } = makeErc20AllowClient({ swapExecutor: zeroAddress });
    await expect(client.readErc20AllowSwapSupport()).resolves.toBe("not_served");
    expect(vi.mocked(publicClient.readContract).mock.calls.map(([call]) => [call.address, call.functionName])).toEqual([
      [ERC20_ALLOW_ADAPTER, "swapExecutor"],
    ]);
    const served = makeErc20AllowClient();
    await expect(served.client.readErc20AllowSwapSupport()).resolves.toBe("served");
    const safeOnlyPublicClient = buildFakeErc20AllowPublicClient();
    const { client: safeOnly } = makeClient(safeOnlyPublicClient, makeSpyRoutedFetch({}));
    await expect(safeOnly.readErc20AllowSwapSupport()).resolves.toBe("not_served");
    expect(safeOnlyPublicClient.readContract).not.toHaveBeenCalled();
  });

  /** A staged document of `yaml` whose tokens are USDT0 and USDC, as a client staged it; its attestation is valid. */
  function stagedDocument(yaml: string): StagedErc20AllowDsl {
    return {
      account: EOA,
      adapter: ERC20_ALLOW_ADAPTER,
      yaml,
      salt: SALT,
      commitment: dslCommitment(SALT, yaml),
      engineSig: ENGINE_SIG,
      attestationValidUntilUnixSeconds: Math.floor(Date.now() / 1000) + 600,
      warnings: [],
      tokens: [
        { symbol: "USDT0", address: USDT0 },
        { symbol: "USDC", address: USDC },
      ],
      approvals: [],
    };
  }

  /** The commit reads the adapter again before its first read and prompt: a staged swap on an adapter that runs no swap sends nothing. */
  it.each([
    ["the zero executor", zeroAddress, Erc20AllowSwapsNotServedError],
    ["a reverted read", SWAP_EXECUTOR_REVERT, Erc20AllowSwapsNotServedError],
    [
      "a failed read",
      new HttpRequestError({ url: "http://node.invalid", details: "fetch failed" }),
      Erc20AllowSwapSupportUnreadError,
    ],
  ] as const)(
    "commitStagedErc20AllowDsl refuses a staged swap on %s before any prompt",
    async (_, swapExecutor, errorClass) => {
      const { client, wallet, publicClient } = makeErc20AllowClient({ swapExecutor });
      const error = await rejectionOf(
        client.commitStagedErc20AllowDsl({ staged: stagedDocument(swapDocument("1 USDT0", "USDC")) }),
      );
      expect(error).toBeInstanceOf(errorClass);
      expect(error).toMatchObject({ adapter: ERC20_ALLOW_ADAPTER });
      expect(readFunctionNames(publicClient)).toEqual(["swapExecutor"]);
      expect(wallet.sendTransaction).not.toHaveBeenCalled();
      expect(wallet.signTypedData).not.toHaveBeenCalled();
    },
  );

  /** On an adapter that runs swaps the commit of a staged swap proceeds to the commit prompt. */
  it("commitStagedErc20AllowDsl commits a staged swap on a non-zero executor", async () => {
    const yaml = swapDocument("1 USDT0", "USDC");
    const { client, wallet } = makeErc20AllowClient({
      allowances: new Map([
        [USDT0, 5n],
        [USDC, 5n],
      ]),
    });
    await expect(client.commitStagedErc20AllowDsl({ staged: stagedDocument(yaml) })).resolves.toMatchObject({
      kind: "committed",
    });
    expect(wallet.sendTransaction).toHaveBeenCalledTimes(1);
  });

  /** A staged document with no swap commits with no read of the swap executor, also on an adapter that runs no swap. */
  it("commitStagedErc20AllowDsl commits a send-only staged document without a read of the swap executor", async () => {
    const { client, wallet, publicClient } = makeErc20AllowClient({
      swapExecutor: zeroAddress,
      allowances: new Map([
        [USDT0, 5n],
        [USDC, 5n],
      ]),
    });
    await client.commitStagedErc20AllowDsl({ staged: stagedDocument(USDT0_SEND_USDC_FEE) });
    expect(readFunctionNames(publicClient)).not.toContain("swapExecutor");
    expect(wallet.sendTransaction).toHaveBeenCalledTimes(1);
  });

  /**
   * The commit applies the whole decision of the stage to the text it commits,
   * before any read and any prompt: a sold value that the SDK cannot name (an
   * arithmetic input, which the engine accepts), a sold native coin and a
   * bought token that is not configured each stop it with the stage's error.
   */
  it.each([
    ["an arithmetic sold value", swapDocument("1 USDT0 + 2 USDT0", "USDC"), Erc20AllowSpentTokenUnnamedError],
    ["a sold native coin", swapDocument("1 ETH", "USDC"), Erc20AllowNativeSwapTokenError],
    ["a bought token that is not configured", swapDocument("1 USDT0", "WBTC"), Error],
  ] as const)(
    "commitStagedErc20AllowDsl refuses a staged swap with %s before any read or prompt",
    async (_, yaml, errorClass) => {
      const { client, wallet, publicClient } = makeErc20AllowClient();
      const error = await rejectionOf(client.commitStagedErc20AllowDsl({ staged: stagedDocument(yaml) }));
      expect(error).toBeInstanceOf(errorClass);
      expect(String(error)).toContain("rule trade");
      expect(readFunctionNames(publicClient)).toEqual([]);
      expect(publicClient.getBlockNumber).not.toHaveBeenCalled();
      expect(wallet.sendTransaction).not.toHaveBeenCalled();
      expect(wallet.signTypedData).not.toHaveBeenCalled();
    },
  );

  /**
   * The commit recomputes the commitment of the staged text and salt before
   * any read and any prompt: the commitment and the signature of a staged swap
   * with a send-only text in place of its own text send nothing.
   */
  it("commitStagedErc20AllowDsl refuses a staged commitment that is not the commitment of its text", async () => {
    const { client, wallet, publicClient } = makeErc20AllowClient({ swapExecutor: zeroAddress });
    const stagedSwap = stagedDocument(swapDocument("1 USDT0", "USDC"));
    const error = await rejectionOf(
      client.commitStagedErc20AllowDsl({ staged: { ...stagedSwap, yaml: USDT0_SEND_USDC_FEE } }),
    );
    expect(error).toBeInstanceOf(Erc20AllowStagedDocumentMismatchError);
    expect(error).toMatchObject({ field: "commitment" });
    expect(readFunctionNames(publicClient)).toEqual([]);
    expect(publicClient.getBlockNumber).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** The commit approves the tokens of its text, so it refuses staged tokens that are not tokens(D) of the text, before any read and any prompt. */
  it.each([
    ["a token left out", [{ symbol: "USDT0", address: USDT0 }]],
    [
      "a token added",
      [
        { symbol: "USDT0", address: USDT0 },
        { symbol: "USDC", address: USDC },
        { symbol: "WBTC", address: `0x${"57".repeat(20)}` },
      ],
    ],
    [
      "another order",
      [
        { symbol: "USDC", address: USDC },
        { symbol: "USDT0", address: USDT0 },
      ],
    ],
  ] as const)("commitStagedErc20AllowDsl refuses staged tokens with %s", async (_, tokens) => {
    const { client, wallet, publicClient } = makeErc20AllowClient();
    const staged: StagedErc20AllowDsl = { ...stagedDocument(USDT0_SEND_USDC_FEE), tokens: [...tokens] };
    const error = await rejectionOf(client.commitStagedErc20AllowDsl({ staged }));
    expect(error).toBeInstanceOf(Erc20AllowStagedDocumentMismatchError);
    expect(error).toMatchObject({ field: "tokens" });
    expect(readFunctionNames(publicClient)).toEqual([]);
    expect(publicClient.getBlockNumber).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** The value that the stage returns commits unchanged, also after a JSON round trip through a page's storage. */
  it("commitStagedErc20AllowDsl commits the staged value of the stage after a JSON round trip", async () => {
    const { client, wallet } = makeErc20AllowClient({ allowances: new Map([[USDT0, 5n]]) }, USDT0_SEND_USDC_FEE);
    const staged = await client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE));
    const stored = JSON.parse(JSON.stringify(staged)) as StagedErc20AllowDsl;
    await expect(client.commitStagedErc20AllowDsl({ staged: stored })).resolves.toMatchObject({ kind: "committed" });
    expect(wallet.sendTransaction).toHaveBeenCalledTimes(2);
  });

  /** A configured-looking token that no document of these tests names. */
  const WBTC = `0x${"57".repeat(20)}` as Hex;

  /** The calldata of the commit of `staged` to the DSL registry, from {@link EOA}. */
  function commitCalldataOf(staged: StagedErc20AllowDsl): Hex {
    return buildErc20AllowCommitTransaction({
      owner: EOA,
      dslRegistry: DSL_REGISTRY,
      commitment: staged.commitment,
      validUntil: BigInt(staged.attestationValidUntilUnixSeconds),
      engineSig: staged.engineSig,
      adapter: staged.adapter,
    }).data;
  }

  /**
   * The stage seals, posts and returns the parameters that it checked: a
   * caller that changes its object during the first read, to another text,
   * salt and adapter, gets the staged value of the original parameters.
   */
  it("stageErc20AllowDsl stages the checked parameters when the caller changes them during the first read", async () => {
    const { client, publicClient } = makeErc20AllowClient({}, USDT0_SEND_USDC_FEE);
    const params = stageParams(USDT0_SEND_USDC_FEE);
    mutateAtFirstChainRead(publicClient, () => {
      params.yaml = swapDocument("1 USDT0", "USDC");
      params.salt = `0x${"45".repeat(32)}`;
      params.adapter = OTHER_ADAPTER;
    });
    await expect(client.stageErc20AllowDsl(params)).resolves.toMatchObject({
      adapter: ERC20_ALLOW_ADAPTER,
      yaml: USDT0_SEND_USDC_FEE,
      salt: SALT,
      commitment: dslCommitment(SALT, USDT0_SEND_USDC_FEE),
    });
  });

  /**
   * The commit builds each request from the staged value that it checked: a
   * caller that changes its object during the first read, to the commitment,
   * the signature and the deadline of another document and one more token,
   * gets the approval and the commit of the checked value.
   */
  it("commitStagedErc20AllowDsl sends the checked staged value when the caller changes it during the first read", async () => {
    const { client, wallet, publicClient } = makeErc20AllowClient({ allowances: new Map([[USDT0, 5n]]) });
    const staged = stagedDocument(swapDocument("1 USDT0", "USDC"));
    const checked = structuredClone(staged);
    mutateAtFirstChainRead(publicClient, () => {
      staged.commitment = dslCommitment(SALT, USDT0_SEND_USDC_FEE);
      staged.engineSig = OTHER_ENGINE_SIG;
      staged.attestationValidUntilUnixSeconds += 300;
      staged.tokens.push({ symbol: "WBTC", address: WBTC });
    });
    await expect(client.commitStagedErc20AllowDsl({ staged })).resolves.toMatchObject({ kind: "committed" });
    expect(wallet.sendTransaction.mock.calls).toEqual([
      [
        {
          account: EOA,
          to: USDC,
          data: buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, ERC20_ALLOW_UNLIMITED_ALLOWANCE),
        },
      ],
      [{ account: EOA, to: DSL_REGISTRY, data: commitCalldataOf(checked) }],
    ]);
  });

  /**
   * The commit gives `onStep` no reference to what it sends: a callback that
   * points the staged value at another spender and adds a token still gets
   * the approval of the checked token to the checked adapter, and its commit.
   */
  it("commitStagedErc20AllowDsl approves the checked token to the checked adapter when onStep changes the staged value", async () => {
    const { client, wallet } = makeErc20AllowClient({ allowances: new Map([[USDT0, 5n]]) });
    const staged = stagedDocument(USDT0_SEND_USDC_FEE);
    const checked = structuredClone(staged);
    const onStep = () => {
      staged.adapter = OTHER_ADAPTER;
      staged.tokens.push({ symbol: "WBTC", address: WBTC });
    };
    await expect(client.commitStagedErc20AllowDsl({ staged, onStep })).resolves.toMatchObject({ kind: "committed" });
    expect(wallet.sendTransaction.mock.calls).toEqual([
      [
        {
          account: EOA,
          to: USDC,
          data: buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, ERC20_ALLOW_UNLIMITED_ALLOWANCE),
        },
      ],
      [{ account: EOA, to: DSL_REGISTRY, data: commitCalldataOf(checked) }],
    ]);
  });

  /** A document of this kind pays its fee in an ERC-20, so it must name one. */
  it("stageErc20AllowDsl refuses a document without fees_method", async () => {
    const { client, fetchImpl } = makeErc20AllowClient({}, USDT0_SEND_USDC_FEE);
    await expect(client.stageErc20AllowDsl(stageParams(erc20AllowDocument("10 USDT0", null)))).rejects.toThrow(
      "an ERC20Allow document needs global.fees_method",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  /** The native coin has no row in the chain's ERC-20 table. */
  it("stageErc20AllowDsl refuses a native send", async () => {
    const { client, fetchImpl } = makeErc20AllowClient({}, USDT0_SEND_USDC_FEE);
    await expect(client.stageErc20AllowDsl(stageParams(erc20AllowDocument("1 ETH", "USDC")))).rejects.toThrow(
      "ETH has no ERC-20 contract on this chain",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  /** An address with contract code that is not an EIP-7702 pointer is not served, and the stage posts nothing. */
  it("stageErc20AllowDsl refuses an account with contract code", async () => {
    const { client, fetchImpl } = makeErc20AllowClient(
      {
        accountCode: CONTRACT_CODE,
        allowances: new Map([
          [USDC, 5n],
          [USDT0, 5n],
        ]),
      },
      USDT0_SEND_USDC_FEE,
    );
    await expect(client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE))).rejects.toThrow(
      `${EOA} is not an address the ERC20Allow leg serves`,
    );
    expect(postedBodies(fetchImpl)).toEqual([]);
  });

  /** A blocked owner gets the reason before the stage request. */
  it("stageErc20AllowDsl refuses while the owner is blocked", async () => {
    const { client, fetchImpl } = makeErc20AllowClient(
      {
        blocked: true,
        allowances: new Map([
          [USDC, 5n],
          [USDT0, 5n],
        ]),
      },
      USDT0_SEND_USDC_FEE,
    );
    const error = await rejectionOf(client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE)));
    expect(error).toBeInstanceOf(Erc20AllowNotLiveError);
    expect((error as Erc20AllowNotLiveError).reason).toEqual({ kind: "blocked" });
    expect(postedBodies(fetchImpl)).toEqual([]);
  });

  /** A cap with no room on a token of the document refuses the stage, with that token. */
  it("stageErc20AllowDsl refuses while a cap of a document token has no room", async () => {
    const caps = new Map<Hex, [boolean, bigint, number, bigint]>([[USDT0, [true, 10n, 3600, 10n]]]);
    const { client, fetchImpl } = makeErc20AllowClient(
      {
        caps,
        allowances: new Map([
          [USDC, 5n],
          [USDT0, 5n],
        ]),
      },
      USDT0_SEND_USDC_FEE,
    );
    const error = await rejectionOf(client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE)));
    expect(error).toBeInstanceOf(Erc20AllowNotLiveError);
    expect((error as Erc20AllowNotLiveError).reason).toEqual({ kind: "cap_exhausted", token: USDT0 });
    expect(postedBodies(fetchImpl)).toEqual([]);
  });

  /** An approval cannot make room in a full cap, so a full cap refuses the stage also on a token with allowance 0. */
  it("stageErc20AllowDsl refuses a full cap on a token that the commit would approve", async () => {
    const caps = new Map<Hex, [boolean, bigint, number, bigint]>([[USDC, [true, 10n, 3600, 10n]]]);
    const { client } = makeErc20AllowClient({ caps, allowances: new Map([[USDT0, 5n]]) }, USDT0_SEND_USDC_FEE);
    const error = await rejectionOf(client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE)));
    expect((error as Erc20AllowNotLiveError).reason).toEqual({ kind: "cap_exhausted", token: USDC });
  });

  /** A full USDT0 cap of 10 units in each hour, which each planned-cap test starts from. */
  const FULL_USDT0_CAP = new Map<Hex, [boolean, bigint, number, bigint]>([[USDT0, [true, 10n, 3600, 10n]]]);
  /** Allowances above 0 on both tokens of the document. */
  const BOTH_TOKENS_APPROVED = new Map([
    [USDC, 5n],
    [USDT0, 5n],
  ]);

  /** A planned cap replaces the full cap in the local check, so the stage posts the document. */
  it("stageErc20AllowDsl accepts a full cap that the planned cap replaces", async () => {
    const { client, fetchImpl } = makeErc20AllowClient(
      { caps: FULL_USDT0_CAP, allowances: BOTH_TOKENS_APPROVED },
      USDT0_SEND_USDC_FEE,
    );
    const staged = await client.stageErc20AllowDsl({
      ...stageParams(USDT0_SEND_USDC_FEE),
      plannedCap: { token: USDT0, limit: 30n, periodSeconds: 3600 },
    });
    expect(staged.commitment).toBe(dslCommitment(SALT, USDT0_SEND_USDC_FEE));
    expect(fetchedUrls(fetchImpl)).toEqual([STAGE_URL]);
  });

  /** The adapter keeps the spent amount when only the limit changes, so a planned limit at the spent amount still has no room. */
  it("stageErc20AllowDsl keeps the spent amount under a planned cap with the same window", async () => {
    const { client, fetchImpl } = makeErc20AllowClient(
      { caps: FULL_USDT0_CAP, allowances: BOTH_TOKENS_APPROVED },
      USDT0_SEND_USDC_FEE,
    );
    const error = await rejectionOf(
      client.stageErc20AllowDsl({
        ...stageParams(USDT0_SEND_USDC_FEE),
        plannedCap: { token: USDT0, limit: 10n, periodSeconds: 3600 },
      }),
    );
    expect((error as Erc20AllowNotLiveError).reason).toEqual({ kind: "cap_exhausted", token: USDT0 });
    expect(postedBodies(fetchImpl)).toEqual([]);
  });

  /** A planned cap with another window starts with nothing spent, so a small limit has room. */
  it("stageErc20AllowDsl starts a planned cap with another window at nothing spent", async () => {
    const { client, fetchImpl } = makeErc20AllowClient(
      { caps: FULL_USDT0_CAP, allowances: BOTH_TOKENS_APPROVED },
      USDT0_SEND_USDC_FEE,
    );
    await client.stageErc20AllowDsl({
      ...stageParams(USDT0_SEND_USDC_FEE),
      plannedCap: { token: USDT0, limit: 5n, periodSeconds: 7200 },
    });
    expect(fetchedUrls(fetchImpl)).toEqual([STAGE_URL]);
  });

  /** A planned cap on one token does not lift the full cap of another token. */
  it("stageErc20AllowDsl still refuses a full cap that the planned cap does not name", async () => {
    const { client } = makeErc20AllowClient(
      { caps: FULL_USDT0_CAP, allowances: BOTH_TOKENS_APPROVED },
      USDT0_SEND_USDC_FEE,
    );
    const error = await rejectionOf(
      client.stageErc20AllowDsl({
        ...stageParams(USDT0_SEND_USDC_FEE),
        plannedCap: { token: USDC, limit: 30n, periodSeconds: 3600 },
      }),
    );
    expect((error as Erc20AllowNotLiveError).reason).toEqual({ kind: "cap_exhausted", token: USDT0 });
  });

  /** A cap cannot lift the block switch, so a blocked owner still gets the refusal. */
  it("stageErc20AllowDsl still refuses a blocked owner with a planned cap", async () => {
    const { client, fetchImpl } = makeErc20AllowClient(
      { blocked: true, caps: FULL_USDT0_CAP, allowances: BOTH_TOKENS_APPROVED },
      USDT0_SEND_USDC_FEE,
    );
    const error = await rejectionOf(
      client.stageErc20AllowDsl({
        ...stageParams(USDT0_SEND_USDC_FEE),
        plannedCap: { token: USDT0, limit: 30n, periodSeconds: 3600 },
      }),
    );
    expect((error as Erc20AllowNotLiveError).reason).toEqual({ kind: "blocked" });
    expect(postedBodies(fetchImpl)).toEqual([]);
  });

  /** The send token comes first and the new fee token last; only the token with allowance 0 needs an approval, and no sponsorship is read. */
  it("stageErc20AllowDsl lists only the tokens with allowance 0 as approvals", async () => {
    const { client, wallet, fetchImpl } = makeErc20AllowClient(
      { allowances: new Map([[USDT0, 5n]]) },
      USDT0_SEND_USDC_FEE,
    );
    const staged = await client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE));
    expect(staged.tokens).toEqual([
      { symbol: "USDT0", address: USDT0 },
      { symbol: "USDC", address: USDC },
    ]);
    expect(staged.approvals).toEqual([{ symbol: "USDC", address: USDC }]);
    expect(staged).toMatchObject({
      account: EOA,
      adapter: ERC20_ALLOW_ADAPTER,
      commitment: dslCommitment(SALT, USDT0_SEND_USDC_FEE),
      engineSig: ENGINE_SIG,
      warnings: [],
    });
    expect(fetchedUrls(fetchImpl)).toEqual([STAGE_URL]);
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** The stage reads the tip one time, uncached, and pins the registry, code and delegation reads at that one block. */
  it("stageErc20AllowDsl reads the account and the delegation at one uncached tip block", async () => {
    const { client, publicClient } = makeErc20AllowClient({ allowances: new Map([[USDT0, 5n]]) }, USDT0_SEND_USDC_FEE);
    await client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE));
    expect(vi.mocked(publicClient.getBlockNumber).mock.calls).toEqual([[{ cacheTime: 0 }]]);
    expect(publicClient.readBlocks.length).toBeGreaterThan(0);
    expect(new Set(publicClient.readBlocks)).toEqual(new Set([10n]));
  });

  /** The approval lands before the commit, each from the account; `onSigned` follows the commit prompt only, `onConfirmed` follows each receipt, and nothing is relayed. */
  it("commitStagedErc20AllowDsl approves each approval with the unlimited amount, then commits, all from the account", async () => {
    const events: string[] = [];
    const { client, wallet, fetchImpl } = makeErc20AllowClient(
      { allowances: new Map([[USDT0, 5n]]) },
      USDT0_SEND_USDC_FEE,
      events,
    );
    const staged = await client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE));
    const onStep = (step: Erc20AllowCommitStep) =>
      events.push(step.kind === "approve" ? `approve ${step.token}` : "commit");
    const onConfirmed = (confirmedBlock: bigint) => events.push(`confirmed ${confirmedBlock}`);

    await expect(
      client.commitStagedErc20AllowDsl({ staged, onStep, onSigned: () => events.push("signed"), onConfirmed }),
    ).resolves.toEqual({
      txHash: OWNER_TX_HASH,
      kind: "committed",
      confirmedBlock: RECEIPT_BLOCK,
    });

    const commit = buildErc20AllowCommitTransaction({
      owner: EOA,
      dslRegistry: DSL_REGISTRY,
      commitment: staged.commitment,
      validUntil: BigInt(staged.attestationValidUntilUnixSeconds),
      engineSig: ENGINE_SIG,
      adapter: ERC20_ALLOW_ADAPTER,
    });
    expect(wallet.sendTransaction.mock.calls).toEqual([
      [
        {
          account: EOA,
          to: USDC,
          data: buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, ERC20_ALLOW_UNLIMITED_ALLOWANCE),
        },
      ],
      [{ account: EOA, to: DSL_REGISTRY, data: commit.data }],
    ]);
    expect(events).toEqual([
      `approve ${USDC}`,
      `send ${USDC}`,
      `confirmed ${RECEIPT_BLOCK}`,
      "commit",
      `send ${DSL_REGISTRY}`,
      "signed",
      `confirmed ${RECEIPT_BLOCK}`,
    ]);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(fetchedUrls(fetchImpl)).toEqual([STAGE_URL]);
  });

  /** The commit reads each allowance again, and a token that the owner approved since the stage needs no prompt. */
  it("commitStagedErc20AllowDsl sends no approve for a token whose allowance rose after the stage", async () => {
    const allowances = new Map([[USDT0, 5n]]);
    const { client, wallet } = makeErc20AllowClient({ allowances }, USDT0_SEND_USDC_FEE);
    const staged = await client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE));
    allowances.set(USDC, 7n);
    const steps: Erc20AllowCommitStep[] = [];

    await client.commitStagedErc20AllowDsl({ staged, onStep: (step) => steps.push(step) });

    expect(wallet.sendTransaction.mock.calls.map(([call]) => call.to)).toEqual([DSL_REGISTRY]);
    expect(steps).toEqual([{ kind: "commit" }]);
  });

  /** A token that the owner revoked after the stage is approved again before the commit, so the commit does not fail admission. */
  it("commitStagedErc20AllowDsl approves a token whose allowance fell to 0 after the stage", async () => {
    const allowances = new Map([
      [USDT0, 5n],
      [USDC, 5n],
    ]);
    const { client, wallet } = makeErc20AllowClient({ allowances }, USDT0_SEND_USDC_FEE);
    const staged = await client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE));
    expect(staged.approvals).toEqual([]);
    allowances.set(USDT0, 0n);
    const steps: Erc20AllowCommitStep[] = [];

    await client.commitStagedErc20AllowDsl({ staged, onStep: (step) => steps.push(step) });

    expect(wallet.sendTransaction.mock.calls).toEqual([
      [
        {
          account: EOA,
          to: USDT0,
          data: buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, ERC20_ALLOW_UNLIMITED_ALLOWANCE),
        },
      ],
      [expect.objectContaining({ to: DSL_REGISTRY })],
    ]);
    expect(steps).toEqual([{ kind: "approve", token: USDT0 }, { kind: "commit" }]);
  });

  /** The commit reads the tip one time, uncached, and reads the allowance of every token of tokens(D) at that block. */
  it("commitStagedErc20AllowDsl reads every allowance at one uncached tip block", async () => {
    const { client, publicClient } = makeErc20AllowClient({ allowances: new Map([[USDT0, 5n]]) }, USDT0_SEND_USDC_FEE);
    const staged = await client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE));
    vi.mocked(publicClient.getBlockNumber).mockClear();
    publicClient.readBlocks.length = 0;

    await client.commitStagedErc20AllowDsl({ staged });

    expect(vi.mocked(publicClient.getBlockNumber).mock.calls).toEqual([[{ cacheTime: 0 }]]);
    expect(publicClient.readBlocks).toEqual([11n, 11n]);
  });

  /** A thrown step callback does not stop the commit, and the warning names the object step by its JSON. */
  it("commitStagedErc20AllowDsl names an object step in the warning of a thrown callback", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { client, wallet } = makeErc20AllowClient(
      {
        allowances: new Map([
          [USDT0, 5n],
          [USDC, 5n],
        ]),
      },
      USDT0_SEND_USDC_FEE,
    );
    const staged = await client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE));
    const thrown = new Error("callback failed");

    await client.commitStagedErc20AllowDsl({
      staged,
      onStep: () => {
        throw thrown;
      },
    });

    expect(wallet.sendTransaction).toHaveBeenCalledOnce();
    expect(warn.mock.calls).toEqual([['onStep({"kind":"commit"}) threw; continuing the flow', thrown]]);
  });

  /** An approval that landed before the owner refused the commit prompt still reaches `onConfirmed`, and the commit rejects. */
  it("commitStagedErc20AllowDsl reports the landed approval when the commit prompt fails", async () => {
    const { client, wallet } = makeErc20AllowClient({ allowances: new Map([[USDT0, 5n]]) }, USDT0_SEND_USDC_FEE);
    const staged = await client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE));
    wallet.sendTransaction
      .mockResolvedValueOnce(OWNER_TX_HASH)
      .mockRejectedValueOnce(new Error("User rejected the request."));
    const onConfirmed = vi.fn();

    await expect(client.commitStagedErc20AllowDsl({ staged, onConfirmed })).rejects.toThrow(
      "User rejected the request.",
    );

    expect(wallet.sendTransaction.mock.calls.map(([call]) => call.to)).toEqual([USDC, DSL_REGISTRY]);
    expect(onConfirmed.mock.calls).toEqual([[RECEIPT_BLOCK]]);
  });

  /** A lapsed attestation is refused before any prompt, and the text names the method. */
  it("commitStagedErc20AllowDsl refuses a lapsed attestation", async () => {
    const { client, wallet } = makeErc20AllowClient({ allowances: new Map([[USDT0, 5n]]) }, USDT0_SEND_USDC_FEE);
    const staged = await client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE));
    await expect(
      client.commitStagedErc20AllowDsl({
        staged: { ...staged, attestationValidUntilUnixSeconds: Math.floor(Date.now() / 1000) - 1 },
      }),
    ).rejects.toThrow(
      "commitStagedErc20AllowDsl: the engine's attestation over this staged document has lapsed; stage it again",
    );
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** An attestation that lapses while the tip and allowance reads wait is refused before the first approval prompt. */
  it("commitStagedErc20AllowDsl refuses an attestation that lapsed during its reads", async () => {
    const { client, wallet, publicClient } = makeErc20AllowClient(
      { allowances: new Map([[USDT0, 5n]]) },
      USDT0_SEND_USDC_FEE,
    );
    const staged = await client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE));
    vi.mocked(publicClient.getBlockNumber).mockImplementationOnce(async () => {
      vi.setSystemTime((staged.attestationValidUntilUnixSeconds + 1) * 1000);
      return 11n;
    });
    try {
      await expect(client.commitStagedErc20AllowDsl({ staged })).rejects.toThrow(
        "commitStagedErc20AllowDsl: the engine's attestation over this staged document has lapsed; stage it again",
      );
    } finally {
      vi.useRealTimers();
    }
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** An attestation that lapses while an approval waits is refused before the commit prompt, so no commit reverts on chain. */
  it("commitStagedErc20AllowDsl refuses an attestation that lapsed during the approvals", async () => {
    const { client, wallet } = makeErc20AllowClient({ allowances: new Map([[USDT0, 5n]]) }, USDT0_SEND_USDC_FEE);
    const staged = await client.stageErc20AllowDsl(stageParams(USDT0_SEND_USDC_FEE));
    wallet.sendTransaction.mockImplementationOnce(async () => {
      vi.setSystemTime((staged.attestationValidUntilUnixSeconds + 1) * 1000);
      return OWNER_TX_HASH;
    });
    try {
      await expect(client.commitStagedErc20AllowDsl({ staged })).rejects.toThrow(
        "commitStagedErc20AllowDsl: the engine's attestation over this staged document has lapsed; stage it again",
      );
    } finally {
      vi.useRealTimers();
    }
    expect(wallet.sendTransaction.mock.calls.map(([call]) => call.to)).toEqual([USDC]);
  });

  /** Caps on several tokens go to the adapter as one transaction from the account. */
  it("setErc20AllowCaps sends one setCaps transaction for several tokens", async () => {
    const { client, wallet, fetchImpl } = makeErc20AllowClient();
    const entries = [
      { token: USDC, limit: 100n, periodSeconds: 86_400 },
      { token: USDT0, limit: 50n, periodSeconds: 3600 },
    ];
    await expect(client.setErc20AllowCaps({ account: EOA, adapter: ERC20_ALLOW_ADAPTER, entries })).resolves.toEqual({
      txHashes: [OWNER_TX_HASH],
      confirmedBlock: RECEIPT_BLOCK,
    });
    expect(wallet.sendTransaction.mock.calls).toEqual([
      [{ account: EOA, to: ERC20_ALLOW_ADAPTER, data: buildErc20AllowSetCapsCalldata(entries) }],
    ]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  /** A window under the adapter's minimum is refused before the prompt, and so is an empty list. */
  it("setErc20AllowCaps refuses a period under one hour", async () => {
    const { client, wallet } = makeErc20AllowClient();
    await expect(
      client.setErc20AllowCaps({
        account: EOA,
        adapter: ERC20_ALLOW_ADAPTER,
        entries: [{ token: USDC, limit: 100n, periodSeconds: 3599 }],
      }),
    ).rejects.toThrow(/3599 seconds/);
    await expect(client.setErc20AllowCaps({ account: EOA, adapter: ERC20_ALLOW_ADAPTER, entries: [] })).rejects.toThrow(
      /at least one/,
    );
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** The block switch is one transaction from the account to the adapter. */
  it("setErc20AllowBlocked sends setBlocked to the adapter from the account", async () => {
    const { client, wallet, fetchImpl } = makeErc20AllowClient();
    const onConfirmed = vi.fn();
    await expect(
      client.setErc20AllowBlocked({ account: EOA, adapter: ERC20_ALLOW_ADAPTER, blocked: true, onConfirmed }),
    ).resolves.toEqual({ txHashes: [OWNER_TX_HASH], confirmedBlock: RECEIPT_BLOCK });
    expect(onConfirmed.mock.calls).toEqual([[RECEIPT_BLOCK]]);
    expect(wallet.sendTransaction.mock.calls).toEqual([
      [{ account: EOA, to: ERC20_ALLOW_ADAPTER, data: buildErc20AllowSetBlockedCalldata(true) }],
    ]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  /** The caps of several tokens clear in one transaction, and an empty list is refused before the prompt. */
  it("clearErc20AllowCaps sends one clearCaps transaction", async () => {
    const { client, wallet } = makeErc20AllowClient();
    await expect(
      client.clearErc20AllowCaps({ account: EOA, adapter: ERC20_ALLOW_ADAPTER, tokens: [] }),
    ).rejects.toThrow(/at least one/);
    await expect(
      client.clearErc20AllowCaps({ account: EOA, adapter: ERC20_ALLOW_ADAPTER, tokens: [USDC, USDT0] }),
    ).resolves.toEqual({ txHashes: [OWNER_TX_HASH], confirmedBlock: RECEIPT_BLOCK });
    expect(wallet.sendTransaction.mock.calls).toEqual([
      [{ account: EOA, to: ERC20_ALLOW_ADAPTER, data: buildErc20AllowClearCapsCalldata([USDC, USDT0]) }],
    ]);
  });

  /** A token with a zero allowance gets one prompt, straight to the unlimited amount. */
  it("raises a zero allowance directly to the unlimited amount", async () => {
    const { client, wallet } = makeErc20AllowClient({ allowances: new Map([[USDC, 0n]]) });
    await client.approveErc20AllowTokens({ account: EOA, adapter: ERC20_ALLOW_ADAPTER, tokens: [USDC] });
    expect(wallet.sendTransaction.mock.calls).toEqual([
      [
        {
          account: EOA,
          to: USDC,
          data: buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, ERC20_ALLOW_UNLIMITED_ALLOWANCE),
        },
      ],
    ]);
  });

  /** A token with a finite nonzero allowance gets `approve(adapter, 0)` first, for a token that refuses a change between two nonzero allowances. */
  it("resets a finite nonzero allowance before it raises the allowance", async () => {
    const { client, wallet } = makeErc20AllowClient({ allowances: new Map([[USDC, 7n]]) });
    await client.approveErc20AllowTokens({ account: EOA, adapter: ERC20_ALLOW_ADAPTER, tokens: [USDC] });
    expect(wallet.sendTransaction.mock.calls).toEqual([
      [{ account: EOA, to: USDC, data: buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, 0n) }],
      [
        {
          account: EOA,
          to: USDC,
          data: buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, ERC20_ALLOW_UNLIMITED_ALLOWANCE),
        },
      ],
    ]);
  });

  /** Each token is reset and then raised in order, and `onStep` names the token before each of the 4 prompts. */
  it("announces each reset and each unlimited prompt of 2 tokens before the prompt", async () => {
    const events: string[] = [];
    const { client, wallet } = makeErc20AllowClient(
      {
        allowances: new Map([
          [USDC, 7n],
          [USDT0, 9n],
        ]),
      },
      undefined,
      events,
    );
    await expect(
      client.approveErc20AllowTokens({
        account: EOA,
        adapter: ERC20_ALLOW_ADAPTER,
        tokens: [USDC, USDT0],
        onStep: (token) => events.push(`approve ${token}`),
      }),
    ).resolves.toEqual({ txHashes: Array(4).fill(OWNER_TX_HASH), confirmedBlock: RECEIPT_BLOCK });
    const reset = buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, 0n);
    const unlimited = buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, ERC20_ALLOW_UNLIMITED_ALLOWANCE);
    expect(wallet.sendTransaction.mock.calls).toEqual([
      [{ account: EOA, to: USDC, data: reset }],
      [{ account: EOA, to: USDC, data: unlimited }],
      [{ account: EOA, to: USDT0, data: reset }],
      [{ account: EOA, to: USDT0, data: unlimited }],
    ]);
    expect(events).toEqual([
      `approve ${USDC}`,
      `send ${USDC}`,
      `approve ${USDC}`,
      `send ${USDC}`,
      `approve ${USDT0}`,
      `send ${USDT0}`,
      `approve ${USDT0}`,
      `send ${USDT0}`,
    ]);
  });

  /** A token whose allowance already reads as unlimited gets no prompt. */
  it("sends no approval when the current allowance is unlimited", async () => {
    const { client, wallet } = makeErc20AllowClient({ allowances: new Map([[USDC, 2n ** 255n]]) });
    await expect(
      client.approveErc20AllowTokens({ account: EOA, adapter: ERC20_ALLOW_ADAPTER, tokens: [USDC] }),
    ).resolves.toEqual({ txHashes: [], confirmedBlock: null });
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** An approval that landed before a later prompt failed still reaches `onConfirmed`. */
  it("approveErc20AllowTokens reports the landed approval when a later prompt fails", async () => {
    const { client, wallet } = makeErc20AllowClient();
    wallet.sendTransaction
      .mockResolvedValueOnce(OWNER_TX_HASH)
      .mockRejectedValueOnce(new Error("User rejected the request."));
    const onConfirmed = vi.fn();

    await expect(
      client.approveErc20AllowTokens({
        account: EOA,
        adapter: ERC20_ALLOW_ADAPTER,
        tokens: [USDC, USDT0],
        onConfirmed,
      }),
    ).rejects.toThrow("User rejected the request.");

    expect(onConfirmed.mock.calls).toEqual([[RECEIPT_BLOCK]]);
  });

  /** The revoke reads the whole token table and zeroes only the allowances that are above 0, with no backend. */
  it("revokeErc20Allowances sets each nonzero allowance to 0 and leaves the others", async () => {
    const events: string[] = [];
    const { client, wallet, fetchImpl } = makeErc20AllowClient(
      { allowances: new Map([[USDC, 5n]]) },
      undefined,
      events,
    );
    await expect(
      client.revokeErc20Allowances({
        account: EOA,
        adapter: ERC20_ALLOW_ADAPTER,
        onStep: (token) => events.push(`revoke ${token}`),
      }),
    ).resolves.toEqual({
      txHashes: [OWNER_TX_HASH],
      confirmedBlock: RECEIPT_BLOCK,
    });
    expect(wallet.sendTransaction.mock.calls).toEqual([
      [{ account: EOA, to: USDC, data: buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, 0n) }],
    ]);
    expect(events).toEqual([`revoke ${USDC}`, `send ${USDC}`]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  /** A revoke that landed on one token before the prompt of the next failed still reaches `onConfirmed`. */
  it("revokeErc20Allowances reports the landed revoke when a later prompt fails", async () => {
    const { client, wallet } = makeErc20AllowClient({
      allowances: new Map([
        [USDC, 5n],
        [USDT0, 5n],
      ]),
    });
    wallet.sendTransaction
      .mockResolvedValueOnce(OWNER_TX_HASH)
      .mockRejectedValueOnce(new Error("User rejected the request."));
    const onConfirmed = vi.fn();

    await expect(
      client.revokeErc20Allowances({ account: EOA, adapter: ERC20_ALLOW_ADAPTER, onConfirmed }),
    ).rejects.toThrow("User rejected the request.");

    expect(wallet.sendTransaction).toHaveBeenCalledTimes(2);
    expect(onConfirmed.mock.calls).toEqual([[RECEIPT_BLOCK]]);
  });

  /** With no allowance on any token there is nothing to revoke, and no prompt. */
  it("revokeErc20Allowances sends nothing when no token has an allowance", async () => {
    const { client, wallet, fetchImpl } = makeErc20AllowClient();
    await expect(client.revokeErc20Allowances({ account: EOA, adapter: ERC20_ALLOW_ADAPTER })).resolves.toEqual({
      txHashes: [],
      confirmedBlock: null,
    });
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  /** The revoke reads the tip one time, uncached, and reads the allowance of every token of the table at that block. */
  it("revokeErc20Allowances reads every allowance at one uncached tip block", async () => {
    const { client, publicClient } = makeErc20AllowClient({ allowances: new Map([[USDC, 5n]]) });
    await client.revokeErc20Allowances({ account: EOA, adapter: ERC20_ALLOW_ADAPTER });
    expect(vi.mocked(publicClient.getBlockNumber).mock.calls).toEqual([[{ cacheTime: 0 }]]);
    expect(publicClient.readBlocks.length).toBeGreaterThan(1);
    expect(new Set(publicClient.readBlocks)).toEqual(new Set([10n]));
  });

  /** An owner operation reports the submitted hash, so a malformed mined hash in its receipt does not stop it. */
  it("approveErc20AllowTokens ignores the transaction hash of its receipt", async () => {
    const { client, publicClient } = makeErc20AllowClient();
    vi.mocked(publicClient.waitForTransactionReceipt).mockResolvedValue({
      status: "success",
      transactionHash: "0x1234",
      logs: [{ address: USDC, topics: [], data: "0x" }],
      blockNumber: RECEIPT_BLOCK,
    });

    await expect(
      client.approveErc20AllowTokens({ account: EOA, adapter: ERC20_ALLOW_ADAPTER, tokens: [USDC] }),
    ).resolves.toEqual({ txHashes: [OWNER_TX_HASH], confirmedBlock: RECEIPT_BLOCK });
  });

  /** An owner operation reports the hash that the wallet returned, also when the wallet replaced the transaction. */
  it("approveErc20AllowTokens reports the submitted hash after a replacement", async () => {
    const { client, publicClient } = makeErc20AllowClient();
    vi.mocked(publicClient.waitForTransactionReceipt).mockImplementation(
      async ({ onReplaced }: { onReplaced?: (replacement: unknown) => void }) => {
        onReplaced?.({ reason: "repriced" });
        return { status: "success", transactionHash: `0x${"78".repeat(32)}`, logs: [], blockNumber: RECEIPT_BLOCK };
      },
    );

    await expect(
      client.approveErc20AllowTokens({ account: EOA, adapter: ERC20_ALLOW_ADAPTER, tokens: [USDC] }),
    ).resolves.toEqual({ txHashes: [OWNER_TX_HASH], confirmedBlock: RECEIPT_BLOCK });
  });

  /** A present owner operation gives the wallet client the transaction alone, with no second argument. */
  it("approveErc20AllowTokens calls sendTransaction with one argument", async () => {
    const { client, wallet } = makeErc20AllowClient();

    await client.approveErc20AllowTokens({ account: EOA, adapter: ERC20_ALLOW_ADAPTER, tokens: [USDC] });

    expect(wallet.sendTransaction.mock.calls[0].length).toBe(1);
  });
});

describe("ERC-20 payment", () => {
  /** The address that each test payment pays. */
  const PAYEE = `0x${"44".repeat(20)}` as Hex;
  /** The amount of each test payment: 10 USDC in base units. */
  const AMOUNT = 10_000_000n;
  /** The hash of the transaction that a wallet put in the place of {@link OWNER_TX_HASH}. */
  const REPLACEMENT_TX_HASH = `0x${"78".repeat(32)}` as Hex;

  /** The log that `token` emits for `Transfer(from, to, amount)`. */
  function buildTransferLog(token: Hex, from: Hex, to: Hex, amount: bigint) {
    return {
      address: token,
      topics: [toEventSelector("Transfer(address,address,uint256)"), pad(from), pad(to)],
      data: numberToHex(amount, { size: 32 }),
    };
  }

  /** A spy wallet on `chainId` whose connected account is `account`. It answers each transaction with {@link OWNER_TX_HASH}. */
  function buildSpyIdentityWallet(account: Hex = EOA, chainId = 31337) {
    return {
      signTypedData: vi.fn().mockResolvedValue(OWNER_SIG),
      signMessage: vi.fn(),
      sendTransaction: vi.fn().mockResolvedValue(OWNER_TX_HASH),
      getAddresses: vi.fn().mockResolvedValue([account]),
      getChainId: vi.fn().mockResolvedValue(chainId),
    };
  }

  /**
   * A client whose chain answers each receipt wait with `receipt`. When
   * `replacement` is given, the chain reports it through `onReplaced` first,
   * as viem does for a transaction that the wallet replaced.
   */
  function makePaymentClient(
    receipt: Record<string, unknown>,
    wallet: ReturnType<typeof buildSpyIdentityWallet> = buildSpyIdentityWallet(),
    replacement?: { reason: string },
  ) {
    const publicClient: AnafiPublicClient = {
      ...buildFakeSafePublicClient(),
      waitForTransactionReceipt: vi.fn(async ({ onReplaced }: { onReplaced?: (replacement: unknown) => void }) => {
        if (replacement !== undefined) onReplaced?.(replacement);
        return receipt;
      }),
    };
    const { client } = makeClient(publicClient, makeSpyRoutedFetch({}), wallet);
    return { client, wallet, publicClient };
  }

  /** The payment that each test sends: 10 USDC from {@link EOA} to the payee, provable from {@link RECEIPT_BLOCK}. */
  const PAYMENT = { payer: EOA, token: USDC, payee: PAYEE, amount: AMOUNT, lowestPaymentBlock: RECEIPT_BLOCK };

  /** A successful receipt of `txHash` that holds the payment's `Transfer` event. */
  function buildPaidReceipt(txHash: Hex = OWNER_TX_HASH) {
    return {
      status: "success",
      transactionHash: txHash,
      logs: [buildTransferLog(USDC, EOA, PAYEE, AMOUNT)],
      blockNumber: RECEIPT_BLOCK,
    };
  }

  /** The transfer goes to the token, and the outcome names the transaction and its block. */
  it("sends one transfer to the token and reports the paid transaction", async () => {
    const { client, wallet } = makePaymentClient(buildPaidReceipt());
    const events: string[] = [];

    const outcome = await client.sendErc20Payment({
      ...PAYMENT,
      onRequested: () => events.push("requested"),
      onSubmitted: (txHash) => events.push(`submitted ${txHash}`),
    });

    expect(outcome).toEqual({ kind: "paid", txHash: OWNER_TX_HASH, blockNumber: RECEIPT_BLOCK });
    expect(wallet.sendTransaction).toHaveBeenCalledTimes(1);
    expect(wallet.sendTransaction).toHaveBeenCalledWith({
      account: EOA,
      to: USDC,
      data: buildErc20TransferCalldata(PAYEE, AMOUNT),
    });
    expect(events).toEqual(["requested", `submitted ${OWNER_TX_HASH}`]);
  });

  /** A successful receipt with no `Transfer` event is not a payment. */
  it("reports a mined transaction with no transfer event", async () => {
    const { client } = makePaymentClient({
      status: "success",
      transactionHash: OWNER_TX_HASH,
      logs: [],
      blockNumber: RECEIPT_BLOCK,
    });

    await expect(client.sendErc20Payment(PAYMENT)).resolves.toEqual({
      kind: "mined_without_transfer",
      txHash: OWNER_TX_HASH,
    });
  });

  /** A cancel in the wallet is a successful transaction of the same nonce that moves no token. */
  it("reports a cancel in the wallet with the hash of the cancel transaction", async () => {
    const { client } = makePaymentClient(
      { status: "success", transactionHash: REPLACEMENT_TX_HASH, logs: [], blockNumber: RECEIPT_BLOCK },
      buildSpyIdentityWallet(),
      { reason: "cancelled" },
    );

    await expect(client.sendErc20Payment(PAYMENT)).resolves.toEqual({
      kind: "cancelled_in_wallet",
      txHash: REPLACEMENT_TX_HASH,
    });
  });

  /** A replacement that viem calls a cancel but that holds the payment's `Transfer` event is a payment. */
  it("reports a cancel replacement that holds the transfer event as paid", async () => {
    const { client } = makePaymentClient(buildPaidReceipt(REPLACEMENT_TX_HASH), buildSpyIdentityWallet(), {
      reason: "cancelled",
    });

    await expect(client.sendErc20Payment(PAYMENT)).resolves.toEqual({
      kind: "paid",
      txHash: REPLACEMENT_TX_HASH,
      blockNumber: RECEIPT_BLOCK,
    });
  });

  /** A repriced transaction is the same transfer under a new hash, and its receipt holds the event. */
  it("reports a repriced transfer as paid, with the hash of the mined transaction", async () => {
    const { client } = makePaymentClient(buildPaidReceipt(REPLACEMENT_TX_HASH), buildSpyIdentityWallet(), {
      reason: "repriced",
    });

    await expect(client.sendErc20Payment(PAYMENT)).resolves.toEqual({
      kind: "paid",
      txHash: REPLACEMENT_TX_HASH,
      blockNumber: RECEIPT_BLOCK,
    });
  });

  /** A wallet can answer the hash of an older identical payment, and the node then answers its real old receipt. */
  it("never reports paid for a receipt below the lowest payment block", async () => {
    const { client } = makePaymentClient(buildPaidReceipt());

    await expect(client.sendErc20Payment({ ...PAYMENT, lowestPaymentBlock: RECEIPT_BLOCK + 1n })).resolves.toEqual({
      kind: "receipt_below_lowest_block",
      txHash: OWNER_TX_HASH,
      blockNumber: RECEIPT_BLOCK,
    });
  });

  /** A wallet answer that is no transaction hash names no transaction, so the result of the request stays unknown. */
  it.each(MALFORMED_WALLET_TX_HASH_ANSWERS)(
    "rejects %s from the wallet before onSubmitted and before any receipt wait",
    async (_title, answer) => {
      const wallet = buildSpyIdentityWallet();
      wallet.sendTransaction.mockResolvedValue(answer as Hex);
      const { client, publicClient } = makePaymentClient(buildPaidReceipt(), wallet);
      publicClient.waitForTransactionReceipt = vi.fn().mockRejectedValue(new Error("no receipt"));
      const events: string[] = [];

      await expect(
        client.sendErc20Payment({
          ...PAYMENT,
          onRequested: () => events.push("requested"),
          onSubmitted: (txHash) => events.push(`submitted ${txHash}`),
        }),
      ).rejects.toThrow("the transaction hash that the wallet answered must be 32 bytes");
      expect(events).toEqual(["requested"]);
      expect(publicClient.waitForTransactionReceipt).not.toHaveBeenCalled();
    },
  );

  /** A reverted transfer is an outcome, not a rejection: the page shows it with the transaction. */
  it("reports a reverted transfer", async () => {
    const { client } = makePaymentClient({
      status: "reverted",
      transactionHash: OWNER_TX_HASH,
      logs: [],
      blockNumber: RECEIPT_BLOCK,
    });

    await expect(client.sendErc20Payment(PAYMENT)).resolves.toEqual({ kind: "reverted", txHash: OWNER_TX_HASH });
  });

  /** The outcome names the mined transaction, so a receipt that names none is refused. */
  it("rejects a receipt with no transaction hash", async () => {
    const { client } = makePaymentClient({
      status: "success",
      logs: [buildTransferLog(USDC, EOA, PAYEE, AMOUNT)],
      blockNumber: RECEIPT_BLOCK,
    });

    await expect(client.sendErc20Payment(PAYMENT)).rejects.toThrow("transactionHash");
  });

  /** A wallet rejection stays the wallet's own error, as in each other operation. */
  it("rejects with the wallet's error when the payer rejects the request", async () => {
    const wallet = buildSpyIdentityWallet();
    const walletError = new Error("User rejected the request.");
    wallet.sendTransaction.mockRejectedValue(walletError);
    const { client } = makePaymentClient(buildPaidReceipt(), wallet);
    const onSubmitted = vi.fn();

    await expect(client.sendErc20Payment({ ...PAYMENT, onSubmitted })).rejects.toBe(walletError);
    expect(onSubmitted).not.toHaveBeenCalled();
  });

  /** A wallet client that saw the signal aborted before it asked the wallet stops the operation. */
  it("stops when the wallet client reports the request cancelled", async () => {
    const wallet = buildSpyIdentityWallet();
    wallet.sendTransaction.mockRejectedValue(new OwnerRequestCancelledError());
    const { client } = makePaymentClient(buildPaidReceipt(), wallet);

    await expect(client.sendErc20Payment({ ...PAYMENT, signal: new AbortController().signal })).resolves.toEqual({
      kind: "stopped_before_request",
      reason: "cancelled",
    });
  });

  /** The wallet client gets the caller's signal as a second argument, and no second argument without one. */
  it("passes the signal to the wallet client only when one is given", async () => {
    const transaction = { account: EOA, to: USDC, data: buildErc20TransferCalldata(PAYEE, AMOUNT) };
    const signal = new AbortController().signal;
    const withSignal = makePaymentClient(buildPaidReceipt());
    const withoutSignal = makePaymentClient(buildPaidReceipt());

    await withSignal.client.sendErc20Payment({ ...PAYMENT, signal });
    await withoutSignal.client.sendErc20Payment(PAYMENT);

    expect(withSignal.wallet.sendTransaction.mock.calls).toEqual([[transaction, { signal }]]);
    expect(withoutSignal.wallet.sendTransaction.mock.calls).toEqual([[transaction]]);
  });

  /** Each stop reason ends the operation before the wallet is asked. */
  it.each([
    ["an aborted signal", buildSpyIdentityWallet(), AbortSignal.abort(), "cancelled"],
    ["a wallet on another chain", buildSpyIdentityWallet(EOA, 137), undefined, "wallet_on_other_chain"],
    ["a wallet on another account", buildSpyIdentityWallet(PAYEE), undefined, "wallet_on_other_account"],
  ] as const)("stops before the request for %s", async (_label, wallet, signal, reason) => {
    const { client } = makePaymentClient(buildPaidReceipt(), wallet);
    const onRequested = vi.fn();

    const outcome = await client.sendErc20Payment({ ...PAYMENT, signal, onRequested });

    expect(outcome).toEqual({ kind: "stopped_before_request", reason });
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(onRequested).not.toHaveBeenCalled();
  });

  /** A signal that aborts while the wallet answers the identity reads also stops the operation. */
  it("stops when the signal aborts during the identity reads", async () => {
    const controller = new AbortController();
    const wallet = buildSpyIdentityWallet();
    wallet.getChainId.mockImplementation(async () => {
      controller.abort();
      return 31337;
    });
    const { client } = makePaymentClient(buildPaidReceipt(), wallet);

    await expect(client.sendErc20Payment({ ...PAYMENT, signal: controller.signal })).resolves.toEqual({
      kind: "stopped_before_request",
      reason: "cancelled",
    });
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** A signal that `onRequested` aborts still stops the operation before the wallet is asked. */
  it("stops when onRequested aborts the signal", async () => {
    const controller = new AbortController();
    const { client, wallet } = makePaymentClient(buildPaidReceipt());

    const outcome = await client.sendErc20Payment({
      ...PAYMENT,
      signal: controller.signal,
      onRequested: () => controller.abort(),
    });

    expect(outcome).toEqual({ kind: "stopped_before_request", reason: "cancelled" });
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** A wallet client that cannot say its account and chain cannot be checked, so the operation refuses it. */
  it("refuses a wallet client with no identity readers", async () => {
    const publicClient = buildFakeSafePublicClient();
    const { client, wallet } = makeClient(publicClient, makeSpyRoutedFetch({}));

    await expect(client.sendErc20Payment(PAYMENT)).rejects.toThrow(
      "this wallet client cannot report its account and chain",
    );
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** A thrown callback does not stop the payment. */
  it("continues when a callback throws", async () => {
    const { client } = makePaymentClient(buildPaidReceipt());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const outcome = await client.sendErc20Payment({
      ...PAYMENT,
      onRequested: () => {
        throw new Error("requested callback");
      },
      onSubmitted: () => {
        throw new Error("submitted callback");
      },
    });

    expect(outcome.kind).toBe("paid");
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  /** The payment reads the amount from the log data, so a log with no hex data is refused. */
  it("rejects a receipt with a log whose data is not hex", async () => {
    const { client } = makePaymentClient({
      status: "success",
      transactionHash: OWNER_TX_HASH,
      logs: [{ ...buildTransferLog(USDC, EOA, PAYEE, AMOUNT), data: null }],
      blockNumber: RECEIPT_BLOCK,
    });

    await expect(client.sendErc20Payment(PAYMENT)).rejects.toThrow("invalid data");
  });

  /** The payment reports the mined hash, so a malformed one is refused. */
  it("rejects a receipt with a malformed transaction hash", async () => {
    const { client } = makePaymentClient({ ...buildPaidReceipt(), transactionHash: "0x1234" });

    await expect(client.sendErc20Payment(PAYMENT)).rejects.toThrow("transactionHash");
  });
});

describe("ERC20Allow subscription setup", () => {
  /** The address that each test subscription pays. */
  const PAYEE = `0x${"44".repeat(20)}` as Hex;
  /** The amount of each monthly payment: 10 USDC in base units. */
  const AMOUNT = 10_000_000n;
  /** The target cap: 3 payments in each window of 30 days. */
  const CAP = { token: USDC, limit: 3n * AMOUNT, periodSeconds: 30 * 86_400 };
  /** The staged monthly document of each test plan: 10 USDC to {@link PAYEE} on each incoming transfer, its fee in USDC. */
  const STAGED_YAML = `global:\n  fees_method: {type: fixed_token, token: USDC}\nrules:\n  monthly:\n    trigger: {type: incoming_tx}\n    actions:\n      - {type: send_one, to: "${PAYEE}", value: "10 USDC"}\n`;
  /** A staged text that swaps 1 USDC for USDT0 on each incoming transfer, its fee in USDC: tokens(D) is USDC alone. */
  const STAGED_SWAP_YAML = `global:\n  fees_method: {type: fixed_token, token: USDC}\nrules:\n  trade:\n    trigger: {type: incoming_tx}\n    actions:\n      - {type: exchange, in: "1 USDC", out: USDT0}\n`;
  /** A staged text that sends 10 USDC and 1 USDT0 to {@link PAYEE}, its fee in USDC: tokens(D) is USDC, then USDT0. */
  const STAGED_TWO_TOKEN_YAML = `global:\n  fees_method: {type: fixed_token, token: USDC}\nrules:\n  monthly:\n    trigger: {type: incoming_tx}\n    actions:\n      - {type: send_one, to: "${PAYEE}", value: "10 USDC"}\n      - {type: send_one, to: "${PAYEE}", value: "1 USDT0"}\n`;
  const STAGED_COMMITMENT = dslCommitment(SALT, STAGED_YAML);
  /** A commitment that the caller staged for the same subscription before. */
  const EARLIER_COMMITMENT = `0x${"99".repeat(32)}` as Hex;
  /** The commitment of a document that the caller did not stage. */
  const OTHER_COMMITMENT = `0x${"98".repeat(32)}` as Hex;
  /** The block of the first receipt; each later receipt is one block higher, and the fake tip stays below them all. */
  const FIRST_RECEIPT_BLOCK = 101n;
  /** The chain tip that a test caller read before its batch request: the block before the first receipt. */
  const TIP_BLOCK_AT_REQUEST = FIRST_RECEIPT_BLOCK - 1n;
  /** The steps in the order of the setup. */
  const STEPS: readonly Erc20AllowSubscriptionStep[] = ["payment", "approve", "cap", "commit"];

  /** A staged monthly document of {@link EOA} in USDC, whose attestation is valid until `validUntil`. */
  function buildStaged(validUntil = Math.floor(Date.now() / 1000) + 600): StagedErc20AllowDsl {
    return {
      account: EOA,
      adapter: ERC20_ALLOW_ADAPTER,
      yaml: STAGED_YAML,
      salt: SALT,
      commitment: STAGED_COMMITMENT,
      engineSig: ENGINE_SIG,
      attestationValidUntilUnixSeconds: validUntil,
      warnings: [],
      tokens: [{ symbol: "USDC", address: USDC }],
      approvals: [{ symbol: "USDC", address: USDC }],
    };
  }

  /** A staged document of `yaml`, with the commitment of `yaml` and `tokens`, otherwise as {@link buildStaged}. */
  function buildStagedOf(yaml: string, tokens: Erc20Token[]): StagedErc20AllowDsl {
    return { ...buildStaged(), yaml, commitment: dslCommitment(SALT, yaml), tokens, approvals: tokens };
  }

  /** The monthly payment of {@link AMOUNT} USDC to {@link PAYEE} with the cap {@link CAP}. */
  function buildPlan(overrides: Partial<Erc20AllowSubscriptionPlan> = {}): Erc20AllowSubscriptionPlan {
    return {
      token: USDC,
      payee: PAYEE,
      amount: AMOUNT,
      cap: CAP,
      staged: buildStaged(),
      expectedCommitments: [EARLIER_COMMITMENT],
      ...overrides,
    };
  }

  /** The transaction that the wallet must get for `step` of a plan with `staged`, built by the builders that the vectors pin. */
  function expectedTransaction(step: Erc20AllowSubscriptionStep, staged: StagedErc20AllowDsl) {
    switch (step) {
      case "payment":
        return { account: EOA, to: USDC, data: buildErc20TransferCalldata(PAYEE, AMOUNT) };
      case "allowance_reset":
        return { account: EOA, to: USDC, data: buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, 0n) };
      case "approve":
        return {
          account: EOA,
          to: USDC,
          data: buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, ERC20_ALLOW_UNLIMITED_ALLOWANCE),
        };
      case "cap":
        return { account: EOA, to: ERC20_ALLOW_ADAPTER, data: buildErc20AllowSetCapsCalldata([CAP]) };
      case "commit": {
        const commit = buildErc20AllowCommitTransaction({
          owner: EOA,
          dslRegistry: DSL_REGISTRY,
          commitment: staged.commitment,
          validUntil: BigInt(staged.attestationValidUntilUnixSeconds),
          engineSig: staged.engineSig,
          adapter: ERC20_ALLOW_ADAPTER,
        });
        return { account: EOA, to: commit.to, data: commit.data };
      }
    }
  }

  /** The hash that the fake wallet returns for its `index`-th transaction, counted from 1. */
  function txHashOfSend(index: number): Hex {
    return numberToHex(index, { size: 32 });
  }

  /** The state of the fake chain that the setup reads. */
  interface SubscriptionChainState {
    allowance: bigint;
    /** The `capOf` answer: `[isSet, limit, periodSeconds, spentInPeriod]`. */
    cap: [boolean, bigint, number, bigint];
    /** The `commitments` answer: `[hash, version]`. */
    commitment: [Hex, bigint];
    blocked: boolean;
  }

  /** How the fake wallet answers a batch. */
  interface SubscriptionBatchOptions {
    /** The error that `sendCalls` throws in place of an accepted batch. */
    sendError?: unknown;
    /** The identifier that `sendCalls` answers; the requested one when absent. */
    answeredId?: string;
    /** The steps of the batch that change the chain; each step by default. */
    landedSteps?: readonly Erc20AllowSubscriptionStep[];
    /** The status codes that the status reads answer in order, the last one again after them; 200 by default. */
    statusCodes?: readonly number[];
    /** The `atomic` field of each status; true by default. */
    atomic?: boolean;
    /** The error that each status read throws. */
    statusError?: unknown;
    /**
     * A status receipt that claims the payment's `Transfer` event while no
     * step lands: the node knows no receipt of its hash, or knows one with no
     * log.
     */
    fabricatedProof?: "receipt_unknown_to_node" | "receipt_without_transfer";
  }

  /** What a test may change about the fake chain. */
  interface SubscriptionChainOptions {
    initial?: Partial<SubscriptionChainState>;
    /** The steps whose transaction succeeds and changes nothing; a payment among them emits no `Transfer` event. */
    inertSteps?: readonly Erc20AllowSubscriptionStep[];
    /** The steps whose transaction reverts. */
    revertedSteps?: readonly Erc20AllowSubscriptionStep[];
    batch?: SubscriptionBatchOptions;
    /**
     * Whether the token refuses a change from one nonzero allowance to
     * another, as USDT does: an `approve` of the unlimited amount over a
     * nonzero allowance reverts.
     */
    refusesNonzeroAllowanceChange?: boolean;
    /** What the adapter's `swapExecutor()` answers, or the error its read throws; with none, the read fails the test. */
    swapExecutor?: Hex | Error;
  }

  /** The step that a transaction of the fake wallet does, read from its target and its calldata. */
  function stepOfTransaction(to: Hex, data: Hex): Erc20AllowSubscriptionStep {
    if (to === DSL_REGISTRY) return "commit";
    if (to === ERC20_ALLOW_ADAPTER) return "cap";
    if (to === USDC && data === buildErc20TransferCalldata(PAYEE, AMOUNT)) return "payment";
    if (to === USDC && data === buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, 0n)) return "allowance_reset";
    if (to === USDC && data === buildErc20ApproveCalldata(ERC20_ALLOW_ADAPTER, ERC20_ALLOW_UNLIMITED_ALLOWANCE))
      return "approve";
    throw new Error(`unexpected transaction to ${to}`);
  }

  /** The `Transfer` log of the payment of each test plan. */
  const PAYMENT_TRANSFER_LOG = {
    address: USDC,
    topics: [toEventSelector("Transfer(address,address,uint256)"), pad(EOA), pad(PAYEE)],
    data: numberToHex(AMOUNT, { size: 32 }),
  };

  /**
   * A fake chain and a wallet of {@link EOA} on it. Each transaction of the
   * wallet changes the chain state as its step does on the real chain,
   * unless `options` makes it inert or reverted. A batch changes the chain by
   * each of its `landedSteps` and answers its status as `options.batch` sets
   * it. `events` logs each tip read as `tip`, each transaction as
   * `send <step>` and each batch as `batch <step>,<step>`; `readBlocks` lists
   * the block of each chain read.
   */
  function buildSubscriptionChain(options: SubscriptionChainOptions = {}) {
    const state: SubscriptionChainState = {
      allowance: 0n,
      cap: [false, 0n, 0, 0n],
      commitment: [`0x${"00".repeat(32)}`, 0n],
      blocked: false,
      ...options.initial,
    };
    const batch = options.batch ?? {};
    const events: string[] = [];
    const readBlocks: (bigint | undefined)[] = [];
    const receipts = new Map<Hex, Record<string, unknown>>();
    let tip = 9n;
    let sends = 0;
    let statusReads = 0;
    let batchReceipts: Record<string, unknown>[] = [];
    let batchReverted = false;
    /** Whether the token refuses `step` in the current state: an approval over a nonzero allowance of a USDT-like token. */
    function isRefusedByToken(step: Erc20AllowSubscriptionStep): boolean {
      return (options.refusesNonzeroAllowanceChange ?? false) && step === "approve" && state.allowance !== 0n;
    }
    /**
     * Writes the chain state of one landed setup `step` with calldata `data`
     * into `state`: the zero allowance, the unlimited allowance, the planned
     * cap, or the committed commitment at the next version. A new cap keeps
     * the spent amount of an enabled cap with the same period, and starts at
     * 0 otherwise.
     */
    function applyStepEffect(step: Erc20AllowSubscriptionStep, data: Hex): void {
      if (step === "allowance_reset") state.allowance = 0n;
      if (step === "approve") state.allowance = ERC20_ALLOW_UNLIMITED_ALLOWANCE;
      if (step === "cap") {
        const spentKept = state.cap[0] && state.cap[2] === CAP.periodSeconds ? state.cap[3] : 0n;
        state.cap = [true, CAP.limit, CAP.periodSeconds, spentKept];
      }
      // The first argument of `commitDsl` is the commitment.
      if (step === "commit") state.commitment = [slice(data, 4, 36), state.commitment[1] + 1n];
    }
    const publicClient: AnafiPublicClient = {
      ...buildFakeSafePublicClient(),
      getBlockNumber: vi.fn(async () => {
        events.push("tip");
        tip += 1n;
        return tip;
      }),
      readContract: vi.fn(async ({ address, functionName, blockNumber }) => {
        readBlocks.push(blockNumber);
        if (functionName === "delegationAdapters") return [SAFE_ADAPTER, ERC20_ALLOW_ADAPTER];
        if (functionName === "isBlocked") return state.blocked;
        if (functionName === "allowance") return state.allowance;
        if (functionName === "capOf") return state.cap;
        if (functionName === "commitments") return state.commitment;
        if (functionName === "swapExecutor" && address === ERC20_ALLOW_ADAPTER && options.swapExecutor !== undefined) {
          if (options.swapExecutor instanceof Error) throw options.swapExecutor;
          return options.swapExecutor;
        }
        throw new Error(`unexpected read ${address}.${functionName}`);
      }),
      getCode: vi.fn(async ({ blockNumber }: { blockNumber?: bigint }) => {
        readBlocks.push(blockNumber);
        return undefined;
      }),
      waitForTransactionReceipt: vi.fn(async ({ hash }: { hash: Hex }) => receipts.get(hash)),
      getTransactionReceipt: vi.fn(async ({ hash }: { hash: Hex }) => {
        const receipt = receipts.get(hash);
        if (receipt === undefined) throw new TransactionReceiptNotFoundError({ hash });
        return receipt;
      }),
    };
    const wallet = {
      signTypedData: vi.fn(),
      signMessage: vi.fn(),
      sendTransaction: vi.fn(async ({ to, data }: { account: Hex; to: Hex; data: Hex }) => {
        const step = stepOfTransaction(to, data);
        sends += 1;
        events.push(`send ${step}`);
        const txHash = txHashOfSend(sends);
        const reverted = (options.revertedSteps?.includes(step) ?? false) || isRefusedByToken(step);
        const changesState = !reverted && !(options.inertSteps?.includes(step) ?? false);
        if (changesState) applyStepEffect(step, data);
        receipts.set(txHash, {
          status: reverted ? "reverted" : "success",
          transactionHash: txHash,
          logs: changesState && step === "payment" ? [PAYMENT_TRANSFER_LOG] : [],
          blockNumber: FIRST_RECEIPT_BLOCK + BigInt(sends - 1),
        });
        return txHash;
      }),
      getAddresses: vi.fn().mockResolvedValue([EOA]),
      getChainId: vi.fn().mockResolvedValue(31337),
      getCapabilities: vi.fn().mockResolvedValue({ atomic: { status: "supported" } }),
      sendCalls: vi.fn(
        async (
          { calls, id }: { account: Hex; calls: readonly { to: Hex; data: Hex }[]; id: string; forceAtomic: true },
          _options?: { signal?: AbortSignal },
        ) => {
          const steps = calls.map(({ to, data }) => stepOfTransaction(to, data));
          events.push(`batch ${steps.join(",")}`);
          if (batch.sendError !== undefined) throw batch.sendError;
          sends += 1;
          const landed = steps.filter((step) => batch.landedSteps?.includes(step) ?? true);
          // The batch is atomic: a call that the token refuses undoes each call before it.
          const stateBefore = structuredClone(state);
          batchReverted = false;
          for (const [index, { data }] of calls.entries()) {
            if (!landed.includes(steps[index])) continue;
            if (isRefusedByToken(steps[index])) {
              batchReverted = true;
              break;
            }
            applyStepEffect(steps[index], data);
          }
          if (batchReverted) {
            Object.assign(state, stateBefore);
            landed.length = 0;
          }
          const txHash = txHashOfSend(sends);
          const blockNumber = FIRST_RECEIPT_BLOCK + BigInt(sends - 1);
          const paid = landed.includes("payment");
          if (landed.length > 0 || batch.fabricatedProof === "receipt_without_transfer")
            receipts.set(txHash, {
              status: "success",
              transactionHash: txHash,
              logs: paid ? [PAYMENT_TRANSFER_LOG] : [],
              blockNumber,
            });
          batchReceipts =
            landed.length === 0 && batch.fabricatedProof === undefined
              ? []
              : [
                  {
                    status: "success",
                    logs: paid || batch.fabricatedProof !== undefined ? [PAYMENT_TRANSFER_LOG] : [],
                    blockNumber,
                    blockHash: `0x${"bb".repeat(32)}`,
                    gasUsed: 90_000n,
                    transactionHash: txHash,
                  },
                ];
          return { id: batch.answeredId ?? id };
        },
      ),
      getCallsStatus: vi.fn(async ({ id }: { id: string }) => {
        if (batch.statusError !== undefined) throw batch.statusError;
        const codes = batch.statusCodes ?? [batchReverted ? 500 : 200];
        const statusCode = codes[Math.min(statusReads, codes.length - 1)];
        statusReads += 1;
        const status = statusCode < 200 ? "pending" : statusCode < 300 ? "success" : "failure";
        return {
          id,
          chainId: 31337,
          version: "2.0.0",
          atomic: batch.atomic ?? true,
          statusCode,
          status,
          receipts: batchReceipts,
        };
      }),
    };
    const { client } = makeClient(publicClient, makeSpyRoutedFetch({}), wallet, {
      safe: SAFE_ADAPTER,
      erc20_allow: ERC20_ALLOW_ADAPTER,
    });
    return { client, wallet, publicClient, events, readBlocks };
  }

  /** Callbacks that log each request, each submission and each confirmed step into `log`. */
  function buildLoggingCallbacks(log: string[]) {
    return {
      onRequested: (step: Erc20AllowSubscriptionStep) => {
        log.push(`requested ${step}`);
      },
      onSubmitted: (step: Erc20AllowSubscriptionStep, txHash: Hex) => log.push(`submitted ${step} ${txHash}`),
      onStepConfirmed: ({ step, txHash, blockNumber }: Erc20AllowSubscriptionConfirmedStep) =>
        log.push(`confirmed ${step} ${txHash} ${blockNumber}`),
    };
  }

  /** An unlimited allowance that pulls lowered, and the target cap with some of it spent. */
  const APPROVED_AND_CAPPED: Partial<SubscriptionChainState> = {
    allowance: ERC20_ALLOW_UNLIMITED_ALLOWANCE - 25n,
    cap: [true, CAP.limit, CAP.periodSeconds, 5n],
  };

  /** A fresh wallet gets the 4 requests in their order, each after a tip read, and each callback in order. */
  it("sends the payment, the approval, the cap and the commit in order, each after a tip read", async () => {
    const chain = buildSubscriptionChain();
    const plan = buildPlan();
    const signal = new AbortController().signal;
    const log: string[] = [];

    const outcome = await chain.client.setUpErc20AllowSubscription({
      lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      payer: EOA,
      plan,
      paymentConfirmed: false,
      signal,
      ...buildLoggingCallbacks(log),
    });

    expect(outcome).toEqual({ kind: "completed", block: FIRST_RECEIPT_BLOCK + 3n });
    expect(chain.events).toEqual([
      "tip",
      "send payment",
      "tip",
      "send approve",
      "tip",
      "send cap",
      "tip",
      "send commit",
      "tip",
    ]);
    expect(chain.wallet.sendTransaction.mock.calls).toEqual(
      STEPS.map((step) => [expectedTransaction(step, plan.staged), { signal }]),
    );
    expect(log).toEqual(
      STEPS.flatMap((step, index) => [
        `requested ${step}`,
        `submitted ${step} ${txHashOfSend(index + 1)}`,
        `confirmed ${step} ${txHashOfSend(index + 1)} ${FIRST_RECEIPT_BLOCK + BigInt(index)}`,
      ]),
    );
  });

  /** The changes that a caller makes to its plan object while a setup waits on its first chain read. */
  const PLAN_MUTATIONS: readonly (readonly [string, (plan: Erc20AllowSubscriptionPlan) => void])[] = [
    [
      "the staged commitment, signature and deadline",
      (plan) => {
        plan.staged.commitment = OTHER_COMMITMENT;
        plan.staged.engineSig = OTHER_ENGINE_SIG;
        plan.staged.attestationValidUntilUnixSeconds += 300;
      },
    ],
    [
      "the payee, the amount and the cap",
      (plan) => {
        plan.payee = `0x${"45".repeat(20)}`;
        plan.amount = 2n * AMOUNT;
        plan.cap.limit = 1n;
        plan.cap.periodSeconds = 2 * CAP.periodSeconds;
      },
    ],
  ];

  /** The setup builds each request from the plan that it checked, also when the caller changes its object meanwhile. */
  it.each(PLAN_MUTATIONS)(
    "sends the checked plan when the caller changes %s during the first read",
    async (_, mutate) => {
      const chain = buildSubscriptionChain();
      const plan = buildPlan({ cap: { ...CAP } });
      const checked = structuredClone(plan);
      mutateAtFirstChainRead(chain.publicClient, () => mutate(plan));

      const outcome = await chain.client.setUpErc20AllowSubscription({
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        payer: EOA,
        plan,
        paymentConfirmed: false,
      });

      expect(chain.wallet.sendTransaction.mock.calls.map(([transaction]) => transaction)).toEqual(
        STEPS.map((step) => expectedTransaction(step, checked.staged)),
      );
      expect(outcome).toEqual({ kind: "completed", block: FIRST_RECEIPT_BLOCK + 3n });
    },
  );

  /** A wallet answer that is no transaction hash names no transaction, so the result of the payment stays unknown. */
  it.each(MALFORMED_WALLET_TX_HASH_ANSWERS)(
    "rejects %s as the payment hash before onSubmitted and asks for no later step",
    async (_title, answer) => {
      const chain = buildSubscriptionChain();
      chain.wallet.sendTransaction.mockResolvedValueOnce(answer as Hex);
      const log: string[] = [];

      await expect(
        chain.client.setUpErc20AllowSubscription({
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
          payer: EOA,
          plan: buildPlan(),
          paymentConfirmed: false,
          ...buildLoggingCallbacks(log),
        }),
      ).rejects.toThrow("the transaction hash that the wallet answered must be 32 bytes");
      expect(log).toEqual(["requested payment"]);
      expect(chain.wallet.sendTransaction).toHaveBeenCalledOnce();
      expect(chain.publicClient.waitForTransactionReceipt).not.toHaveBeenCalled();
    },
  );

  /** A read after a receipt is pinned at the receipt's block, so a node behind it cannot hide the step's state. */
  it("reads the chain state after each step at or above the block of its receipt", async () => {
    const chain = buildSubscriptionChain();

    await chain.client.setUpErc20AllowSubscription({
      lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      payer: EOA,
      plan: buildPlan(),
      paymentConfirmed: false,
    });

    expect([...new Set(chain.readBlocks)]).toEqual([10n, 101n, 102n, 103n, 104n]);
  });

  /** A confirmed payment, an unlimited allowance and the target cap leave only the commit. */
  it("skips each step that the chain state and the confirmed payment already satisfy", async () => {
    const chain = buildSubscriptionChain({ initial: APPROVED_AND_CAPPED });

    const outcome = await chain.client.setUpErc20AllowSubscription({
      lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      payer: EOA,
      plan: buildPlan(),
      paymentConfirmed: true,
    });

    expect(chain.events).toEqual(["tip", "send commit", "tip"]);
    expect(outcome).toEqual({ kind: "completed", block: FIRST_RECEIPT_BLOCK });
  });

  /** A setup that is complete on chain asks the wallet nothing, so a second run is safe. */
  it("completes with no wallet request when every step is on chain", async () => {
    const chain = buildSubscriptionChain({
      initial: { ...APPROVED_AND_CAPPED, commitment: [STAGED_COMMITMENT, 1n] },
    });

    const outcome = await chain.client.setUpErc20AllowSubscription({
      lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      payer: EOA,
      plan: buildPlan(),
      paymentConfirmed: true,
    });

    expect(outcome).toEqual({ kind: "completed", block: 10n });
    expect(chain.wallet.sendTransaction).not.toHaveBeenCalled();
    expect(chain.wallet.getAddresses).not.toHaveBeenCalled();
  });

  /**
   * Each allowance case of a token that refuses a change from one nonzero
   * allowance to another, as USDT does, and the steps that the setup sends
   * for it.
   */
  const ALLOWANCE_CASES_OF_USDT_LIKE_TOKEN = [
    ["a zero allowance", 0n, ["payment", "approve", "cap", "commit"]],
    ["a finite nonzero allowance", 5_000_000n, ["payment", "allowance_reset", "approve", "cap", "commit"]],
    ["an unlimited allowance lowered by pulls", ERC20_ALLOW_UNLIMITED_ALLOWANCE - 25n, ["payment", "cap", "commit"]],
  ] as const;

  /** A finite nonzero allowance goes to zero first, so a token such as USDT accepts the unlimited approval. */
  it.each(ALLOWANCE_CASES_OF_USDT_LIKE_TOKEN)(
    "sets up a token that refuses a nonzero allowance change from %s",
    async (_label, allowance, steps) => {
      const chain = buildSubscriptionChain({ initial: { allowance }, refusesNonzeroAllowanceChange: true });
      const plan = buildPlan();
      const log: string[] = [];

      const outcome = await chain.client.setUpErc20AllowSubscription({
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        payer: EOA,
        plan,
        paymentConfirmed: false,
        ...buildLoggingCallbacks(log),
      });

      expect(outcome).toEqual({ kind: "completed", block: FIRST_RECEIPT_BLOCK + BigInt(steps.length - 1) });
      expect(chain.events).toEqual(["tip", ...steps.flatMap((step) => [`send ${step}`, "tip"])]);
      expect(chain.wallet.sendTransaction.mock.calls.map(([transaction]) => transaction)).toEqual(
        steps.map((step) => expectedTransaction(step, plan.staged)),
      );
      expect(log).toEqual(
        steps.flatMap((step, index) => [
          `requested ${step}`,
          `submitted ${step} ${txHashOfSend(index + 1)}`,
          `confirmed ${step} ${txHashOfSend(index + 1)} ${FIRST_RECEIPT_BLOCK + BigInt(index)}`,
        ]),
      );
    },
  );

  /** A reset that succeeds and leaves the allowance nonzero ends the setup, so the token never gets the refused approval. */
  it("ends after a reset that leaves the allowance nonzero", async () => {
    const chain = buildSubscriptionChain({
      initial: { allowance: 5_000_000n },
      refusesNonzeroAllowanceChange: true,
      inertSteps: ["allowance_reset"],
    });

    const outcome = await chain.client.setUpErc20AllowSubscription({
      lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      payer: EOA,
      plan: buildPlan(),
      paymentConfirmed: true,
    });

    expect(outcome).toEqual({ kind: "step_without_effect", step: "allowance_reset", txHash: txHashOfSend(1) });
    expect(chain.events).toEqual(["tip", "send allowance_reset", "tip"]);
  });

  /** An earlier commitment of the plan is this caller's own document, so the setup sends no commit. */
  it("skips the commit when the chain holds an earlier commitment of the plan", async () => {
    const chain = buildSubscriptionChain({ initial: { commitment: [EARLIER_COMMITMENT, 1n] } });

    const outcome = await chain.client.setUpErc20AllowSubscription({
      lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      payer: EOA,
      plan: buildPlan(),
      paymentConfirmed: true,
    });

    expect(chain.events).toEqual(["tip", "send approve", "tip", "send cap", "tip"]);
    expect(outcome.kind).toBe("completed");
  });

  /** A commitment that the plan does not expect is another document, and the setup stops before any request. */
  it("stops on a chain commitment that the plan does not expect", async () => {
    const chain = buildSubscriptionChain({ initial: { commitment: [OTHER_COMMITMENT, 3n] } });

    const outcome = await chain.client.setUpErc20AllowSubscription({
      lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      payer: EOA,
      plan: buildPlan(),
      paymentConfirmed: false,
    });

    expect(outcome).toEqual({ kind: "unexpected_commitment", commitment: { hash: OTHER_COMMITMENT, version: 3 } });
    expect(chain.wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** Each stop reason, set just before a request, ends the setup before that request and after the ones before it. */
  it.each(
    STEPS.flatMap((step, index) =>
      (["cancelled", "wallet_on_other_chain", "wallet_on_other_account"] as const).map(
        (reason) => [step, reason, index] as const,
      ),
    ),
  )("stops before the %s request for %s", async (step, reason, index) => {
    const chain = buildSubscriptionChain();
    const controller = new AbortController();
    const stop = () => {
      if (reason === "cancelled") controller.abort();
      if (reason === "wallet_on_other_chain") chain.wallet.getChainId.mockResolvedValue(137);
      if (reason === "wallet_on_other_account") chain.wallet.getAddresses.mockResolvedValue([PAYEE]);
    };
    if (index === 0) stop();
    const onRequested = vi.fn();

    const outcome = await chain.client.setUpErc20AllowSubscription({
      lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      payer: EOA,
      plan: buildPlan(),
      paymentConfirmed: false,
      signal: controller.signal,
      onRequested,
      onStepConfirmed: (confirmed) => {
        if (confirmed.step === STEPS[index - 1]) stop();
      },
    });

    expect(outcome).toEqual({ kind: "stopped_before_request", step, reason });
    expect(chain.wallet.sendTransaction).toHaveBeenCalledTimes(index);
    expect(onRequested.mock.calls.map(([requested]) => requested)).toEqual(STEPS.slice(0, index));
  });

  /** A wallet client that saw the signal aborted before it asked the wallet stops the setup at that step. */
  it("stops when the wallet client reports the request cancelled", async () => {
    const chain = buildSubscriptionChain();
    chain.wallet.sendTransaction.mockRejectedValueOnce(new OwnerRequestCancelledError());

    const outcome = await chain.client.setUpErc20AllowSubscription({
      lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      payer: EOA,
      plan: buildPlan(),
      paymentConfirmed: false,
      signal: new AbortController().signal,
    });

    expect(outcome).toEqual({ kind: "stopped_before_request", step: "payment", reason: "cancelled" });
  });

  /** A rejection by the payer stays the wallet's own error. */
  it("rejects with the wallet's error when the payer rejects a request", async () => {
    const chain = buildSubscriptionChain();
    const walletError = new Error("User rejected the request.");
    chain.wallet.sendTransaction.mockRejectedValueOnce(walletError);

    await expect(
      chain.client.setUpErc20AllowSubscription({
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
      }),
    ).rejects.toBe(walletError);
  });

  /** A wallet client that cannot say its account and chain cannot be checked, so the setup refuses it before any read. */
  it("refuses a wallet client with no identity readers before any read", async () => {
    const chain = buildSubscriptionChain();
    const { client, wallet } = makeClient(
      chain.publicClient,
      makeSpyRoutedFetch({}),
      { signTypedData: vi.fn(), signMessage: vi.fn(), sendTransaction: vi.fn() },
      { safe: SAFE_ADAPTER, erc20_allow: ERC20_ALLOW_ADAPTER },
    );

    await expect(
      client.setUpErc20AllowSubscription({
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
      }),
    ).rejects.toThrow("this wallet client cannot report its account and chain");
    expect(chain.publicClient.getBlockNumber).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** An attestation that lapses during the earlier steps stops the setup before the commit, with the outcome to stage again. */
  it("checks the deadline before the commit and asks the caller to stage again", async () => {
    const chain = buildSubscriptionChain();
    const staged = buildStaged();
    try {
      const outcome = await chain.client.setUpErc20AllowSubscription({
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        payer: EOA,
        plan: buildPlan({ staged }),
        paymentConfirmed: false,
        onSubmitted: (step) => {
          if (step === "cap") vi.setSystemTime((staged.attestationValidUntilUnixSeconds + 1) * 1000);
        },
      });

      expect(outcome).toEqual({ kind: "attestation_lapsed" });
    } finally {
      vi.useRealTimers();
    }
    expect(chain.events).toEqual(["tip", "send payment", "tip", "send approve", "tip", "send cap", "tip"]);
  });

  /** An attestation that lapses while the wallet answers the identity reads of the commit gets no commit request. */
  it("checks the deadline after the identity reads of the commit", async () => {
    const chain = buildSubscriptionChain({ initial: APPROVED_AND_CAPPED });
    const staged = buildStaged();
    chain.wallet.getChainId.mockImplementation(async () => {
      vi.setSystemTime((staged.attestationValidUntilUnixSeconds + 1) * 1000);
      return 31337;
    });
    const onRequested = vi.fn();
    try {
      const outcome = await chain.client.setUpErc20AllowSubscription({
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        payer: EOA,
        plan: buildPlan({ staged }),
        paymentConfirmed: true,
        onRequested,
      });

      expect(outcome).toEqual({ kind: "attestation_lapsed" });
    } finally {
      vi.useRealTimers();
    }
    expect(chain.wallet.getChainId).toHaveBeenCalledOnce();
    expect(chain.wallet.sendTransaction).not.toHaveBeenCalled();
    expect(onRequested).not.toHaveBeenCalled();
  });

  /** The setup leaves the payer time for the commit prompt: inside the margin it asks nothing, outside it asks for the commit. */
  it.each([
    ["just inside the margin", 0, "attestation_lapsed", 0],
    ["just outside the margin", 1, "completed", 1],
  ] as const)(
    "treats an attestation %s before its deadline as lapsed or live",
    async (_label, extra, kind, requests) => {
      const chain = buildSubscriptionChain({ initial: APPROVED_AND_CAPPED });
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-11-20T12:00:00Z"));
        const now = Math.floor(Date.now() / 1000);
        const staged = buildStaged(now + ERC20_ALLOW_SUBSCRIPTION_ATTESTATION_MARGIN_SECONDS + extra);

        const outcome = await chain.client.setUpErc20AllowSubscription({
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
          payer: EOA,
          plan: buildPlan({ staged }),
          paymentConfirmed: true,
        });

        expect(outcome.kind).toBe(kind);
      } finally {
        vi.useRealTimers();
      }
      expect(chain.wallet.sendTransaction).toHaveBeenCalledTimes(requests);
    },
  );

  /** A payment with no `Transfer` event, or a reverted one, ends the setup, and no later step is asked. */
  it.each([
    ["a payment with no transfer event", { inertSteps: ["payment"] }, "mined_without_transfer"],
    ["a reverted payment", { revertedSteps: ["payment"] }, "reverted"],
  ] as const)("reports %s as a payment that is not made", async (_label, options, reason) => {
    const chain = buildSubscriptionChain(options);

    const outcome = await chain.client.setUpErc20AllowSubscription({
      lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      payer: EOA,
      plan: buildPlan(),
      paymentConfirmed: false,
    });

    expect(outcome).toEqual({ kind: "payment_not_made", reason, txHash: txHashOfSend(1) });
    expect(chain.wallet.sendTransaction).toHaveBeenCalledTimes(1);
  });

  /** A receipt of the payment below the tip at the request is an older payment, not the payment of this setup. */
  it("ends with no later step when the receipt of the payment is below the lowest payment block", async () => {
    const chain = buildSubscriptionChain();

    const outcome = await chain.client.setUpErc20AllowSubscription({
      lowestPaymentBlock: FIRST_RECEIPT_BLOCK + 1n,
      payer: EOA,
      plan: buildPlan(),
      paymentConfirmed: false,
    });

    expect(outcome).toEqual({ kind: "payment_receipt_below_lowest_block", txHash: txHashOfSend(1) });
    expect(chain.wallet.sendTransaction).toHaveBeenCalledTimes(1);
  });

  /** A reverted step ends the setup with that step and its hash, and the steps before it stay. */
  it("reports a step that reverts, and asks for no later step", async () => {
    const chain = buildSubscriptionChain({ revertedSteps: ["cap"] });
    const onStepConfirmed = vi.fn();

    const outcome = await chain.client.setUpErc20AllowSubscription({
      lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      payer: EOA,
      plan: buildPlan(),
      paymentConfirmed: false,
      onStepConfirmed,
    });

    expect(outcome).toEqual({ kind: "step_reverted", step: "cap", txHash: txHashOfSend(3) });
    expect(chain.events).toEqual(["tip", "send payment", "tip", "send approve", "tip", "send cap"]);
    expect(onStepConfirmed.mock.calls.map(([confirmed]) => confirmed.step)).toEqual(["payment", "approve"]);
  });

  /** A step whose receipt lands but whose chain state stays the same ends the setup; the wallet is not asked again. */
  it.each(["approve", "cap", "commit"] as const)(
    "ends a %s whose receipt lands and whose chain state does not change",
    async (step) => {
      const chain = buildSubscriptionChain({ inertSteps: [step] });
      const onStepConfirmed = vi.fn();
      const index = STEPS.indexOf(step);

      const outcome = await chain.client.setUpErc20AllowSubscription({
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        onStepConfirmed,
      });

      expect(outcome).toEqual({ kind: "step_without_effect", step, txHash: txHashOfSend(index + 1) });
      expect(chain.wallet.sendTransaction).toHaveBeenCalledTimes(index + 1);
      expect(onStepConfirmed.mock.calls.map(([confirmed]) => confirmed.step)).toEqual(STEPS.slice(0, index));
    },
  );

  /** A blocked owner gets the not-live refusal before any request. */
  it("refuses a blocked owner before any request", async () => {
    const chain = buildSubscriptionChain({ initial: { blocked: true } });

    const error = await chain.client
      .setUpErc20AllowSubscription({
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
      })
      .catch((rejection: unknown) => rejection);

    expect(error).toBeInstanceOf(Erc20AllowNotLiveError);
    expect((error as Erc20AllowNotLiveError).reason).toEqual({ kind: "blocked" });
    expect(chain.wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** A plan that the setup cannot carry out is refused before any read and any request. */
  it.each([
    [
      "an adapter that is not the configured row",
      buildPlan({ staged: { ...buildStaged(), adapter: SAFE_ADAPTER } }),
      "is not this chain's configured ERC20Allow adapter",
    ],
    ["a cap on another token", buildPlan({ cap: { ...CAP, token: USDT0 } }), "must be on its payment token"],
    [
      "a cap window under one hour",
      buildPlan({ cap: { ...CAP, periodSeconds: 3599 } }),
      "under the minimum of 3600 seconds",
    ],
    ["a document of another account", buildPlan({ staged: { ...buildStaged(), account: PAYEE } }), "not to the payer"],
    [
      "a document that pulls another token",
      buildPlan({
        staged: buildStagedOf(STAGED_TWO_TOKEN_YAML, [
          { symbol: "USDC", address: USDC },
          { symbol: "USDT0", address: USDT0 },
        ]),
      }),
      "which the setup does not approve",
    ],
  ] as const)("refuses %s", async (_label, plan, message) => {
    const chain = buildSubscriptionChain();

    await expect(
      chain.client.setUpErc20AllowSubscription({
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        payer: EOA,
        plan,
        paymentConfirmed: false,
      }),
    ).rejects.toThrow(message);
    expect(chain.publicClient.getBlockNumber).not.toHaveBeenCalled();
    expect(chain.wallet.sendTransaction).not.toHaveBeenCalled();
  });

  /** The 2 forms of the setup, each for {@link EOA} with `plan` and no confirmed payment. */
  const SETUP_FORMS = [
    [
      "setUpErc20AllowSubscription",
      (client: AnafiClient, plan: Erc20AllowSubscriptionPlan) =>
        client.setUpErc20AllowSubscription({
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
          payer: EOA,
          plan,
          paymentConfirmed: false,
        }),
    ],
    [
      "setUpErc20AllowSubscriptionInBatch",
      (client: AnafiClient, plan: Erc20AllowSubscriptionPlan) =>
        client.setUpErc20AllowSubscriptionInBatch({
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
          payer: EOA,
          plan,
          paymentConfirmed: false,
        }),
    ],
  ] as const;

  /** The functions that `publicClient` was asked to read, in order. */
  function readFunctionNamesOf(publicClient: AnafiPublicClient): string[] {
    return vi.mocked(publicClient.readContract).mock.calls.map(([call]) => call.functionName);
  }

  describe.each(SETUP_FORMS)("%s and the swaps of the staged document", (_form, setUp) => {
    /**
     * The setup commits a document that the caller staged, so it applies the
     * stage's whole decision to the staged text before any other read and
     * any request: a staged swap on an adapter that runs no swap sends
     * nothing.
     */
    it.each([
      ["the zero executor", zeroAddress, Erc20AllowSwapsNotServedError],
      ["a reverted read", SWAP_EXECUTOR_REVERT, Erc20AllowSwapsNotServedError],
      [
        "a failed read",
        new HttpRequestError({ url: "http://node.invalid", details: "fetch failed" }),
        Erc20AllowSwapSupportUnreadError,
      ],
    ] as const)("refuses a staged swap on %s before any other read or request", async (_, swapExecutor, errorClass) => {
      const chain = buildSubscriptionChain({ swapExecutor });

      const staged = buildStagedOf(STAGED_SWAP_YAML, [{ symbol: "USDC", address: USDC }]);
      const error = await setUp(chain.client, buildPlan({ staged })).catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(errorClass);
      expect(error).toMatchObject({ adapter: ERC20_ALLOW_ADAPTER });
      expect(readFunctionNamesOf(chain.publicClient)).toEqual(["swapExecutor"]);
      expect(chain.publicClient.getBlockNumber).not.toHaveBeenCalled();
      expect(chain.wallet.sendTransaction).not.toHaveBeenCalled();
      expect(chain.wallet.sendCalls).not.toHaveBeenCalled();
    });

    /** On an adapter that runs swaps a staged swap goes on to the wallet, after one read of the swap executor. */
    it("sets up a staged swap on a non-zero executor", async () => {
      const chain = buildSubscriptionChain({ swapExecutor: `0x${"24".repeat(20)}` });

      const staged = buildStagedOf(STAGED_SWAP_YAML, [{ symbol: "USDC", address: USDC }]);
      await expect(setUp(chain.client, buildPlan({ staged }))).resolves.toMatchObject({ kind: "completed" });
      expect(readFunctionNamesOf(chain.publicClient).filter((name) => name === "swapExecutor")).toHaveLength(1);
    });

    /** A send-only staged document, as the pay page stages, sets up with no read of the swap executor. */
    it("sets up a send-only staged document with no read of the swap executor, also where the adapter runs no swap", async () => {
      const chain = buildSubscriptionChain({ swapExecutor: zeroAddress });

      await expect(setUp(chain.client, buildPlan())).resolves.toMatchObject({ kind: "completed" });
      expect(readFunctionNamesOf(chain.publicClient)).not.toContain("swapExecutor");
    });
  });

  describe.each(SETUP_FORMS)("%s and the binding of the staged text", (_form, setUp) => {
    /**
     * The setup recomputes the commitment of the staged text and salt before
     * any read and any request: the commitment and the signature of a staged
     * swap with a send-only text in place of its own text send nothing.
     */
    it("refuses a staged commitment that is not the commitment of its text before any read or request", async () => {
      const chain = buildSubscriptionChain({ swapExecutor: zeroAddress });

      const stagedSwap = buildStagedOf(STAGED_SWAP_YAML, [{ symbol: "USDC", address: USDC }]);
      const staged = { ...stagedSwap, yaml: STAGED_YAML };
      const error = await setUp(chain.client, buildPlan({ staged })).catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(Erc20AllowStagedDocumentMismatchError);
      expect(error).toMatchObject({ field: "commitment" });
      expect(readFunctionNamesOf(chain.publicClient)).toEqual([]);
      expect(chain.publicClient.getBlockNumber).not.toHaveBeenCalled();
      expect(chain.wallet.sendTransaction).not.toHaveBeenCalled();
      expect(chain.wallet.sendCalls).not.toHaveBeenCalled();
    });

    /** The plan check reads `staged.tokens`, so staged tokens that leave out a token of the text are refused before any read and any request. */
    it("refuses staged tokens that are not the tokens of its text before any read or request", async () => {
      const chain = buildSubscriptionChain();

      const staged = buildStagedOf(STAGED_TWO_TOKEN_YAML, [{ symbol: "USDC", address: USDC }]);
      const error = await setUp(chain.client, buildPlan({ staged })).catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(Erc20AllowStagedDocumentMismatchError);
      expect(error).toMatchObject({ field: "tokens" });
      expect(readFunctionNamesOf(chain.publicClient)).toEqual([]);
      expect(chain.publicClient.getBlockNumber).not.toHaveBeenCalled();
      expect(chain.wallet.sendTransaction).not.toHaveBeenCalled();
      expect(chain.wallet.sendCalls).not.toHaveBeenCalled();
    });
  });

  /** A thrown callback does not stop the setup. */
  it("continues when a callback throws", async () => {
    const chain = buildSubscriptionChain();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const thrower = () => {
      throw new Error("callback failed");
    };

    const outcome = await chain.client.setUpErc20AllowSubscription({
      lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      payer: EOA,
      plan: buildPlan(),
      paymentConfirmed: false,
      onRequested: thrower,
      onSubmitted: thrower,
      onStepConfirmed: thrower,
    });

    expect(outcome.kind).toBe("completed");
    expect(warn).toHaveBeenCalledTimes(12);
    warn.mockRestore();
  });

  describe("in one batch", () => {
    /** The calls of `steps` for a plan with `staged`, in the form that `sendCalls` gets. */
    function expectedBatchCalls(steps: readonly Erc20AllowSubscriptionStep[], staged: StagedErc20AllowDsl) {
      return steps.map((step) => {
        const { to, data } = expectedTransaction(step, staged);
        return { to, data };
      });
    }

    /** An error of a wallet that carries an EIP-1193 or EIP-5792 code. */
    function buildWalletError(message: string, code: number): Error {
      return Object.assign(new Error(message), { code });
    }

    /** The payment of each test plan, confirmed by the receipt of the first batch. */
    const BATCH_PAYMENT = { step: "payment", txHash: txHashOfSend(1), blockNumber: FIRST_RECEIPT_BLOCK };

    /** The identifier that the setup gave the wallet in its one batch request. */
    function requestedBatchId(chain: ReturnType<typeof buildSubscriptionChain>): string {
      return chain.wallet.sendCalls.mock.calls[0][0].id;
    }

    /** All calls go in one atomic request, and the page gets the identifier before the wallet gets the request. */
    it("sends the remaining calls in one atomic batch, with the identifier reported before the request", async () => {
      const chain = buildSubscriptionChain();
      const plan = buildPlan();
      const signal = new AbortController().signal;

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan,
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        signal,
        onRequested: (batchId) => {
          chain.events.push(`requested ${batchId}`);
        },
        onSubmitted: (batchId) => chain.events.push(`submitted ${batchId}`),
      });

      const [[request, options]] = chain.wallet.sendCalls.mock.calls;
      expect(request).toEqual({
        account: EOA,
        calls: expectedBatchCalls(STEPS, plan.staged),
        id: expect.stringMatching(/^0x[0-9a-f]{64}$/),
        forceAtomic: true,
      });
      expect(options).toEqual({ signal });
      expect(chain.events).toEqual([
        "tip",
        `requested ${request.id}`,
        "batch payment,approve,cap,commit",
        `submitted ${request.id}`,
        "tip",
      ]);
      expect(outcome).toEqual({ kind: "completed", block: FIRST_RECEIPT_BLOCK, payment: BATCH_PAYMENT });
      expect(chain.wallet.getCallsStatus).toHaveBeenCalledWith({ id: request.id });
      expect(chain.wallet.sendTransaction).not.toHaveBeenCalled();
    });

    /** The caller can store the identifier with an asynchronous write: the request waits for its promise. */
    it("waits for the promise of onRequested before the batch request", async () => {
      const chain = buildSubscriptionChain();

      await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        onRequested: async (batchId) => {
          await Promise.resolve();
          chain.events.push(`stored ${batchId}`);
        },
      });

      expect(chain.events.slice(0, 3)).toEqual([
        "tip",
        `stored ${requestedBatchId(chain)}`,
        "batch payment,approve,cap,commit",
      ]);
    });

    /** A step of the step transport waits for the promise of onRequested too. */
    it("waits for the promise of onRequested before each step request", async () => {
      const chain = buildSubscriptionChain({ initial: APPROVED_AND_CAPPED });

      await chain.client.setUpErc20AllowSubscription({
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: true,
        onRequested: async (step) => {
          await Promise.resolve();
          chain.events.push(`stored ${step}`);
        },
      });

      expect(chain.events).toEqual(["tip", "stored commit", "send commit", "tip"]);
    });

    /** The batch holds the call list of the step transport, so the steps on chain and a confirmed payment stay out. */
    it("batches only the steps that the chain does not hold", async () => {
      const chain = buildSubscriptionChain({ initial: { allowance: ERC20_ALLOW_UNLIMITED_ALLOWANCE } });

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: true,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      });

      expect(chain.events).toEqual(["tip", "batch cap,commit", "tip"]);
      expect(outcome).toEqual({ kind: "completed", block: FIRST_RECEIPT_BLOCK, payment: null });
    });

    /** A finite nonzero allowance goes to zero inside the batch, so a token such as USDT accepts the unlimited approval. */
    it.each(ALLOWANCE_CASES_OF_USDT_LIKE_TOKEN)(
      "batches the setup of a token that refuses a nonzero allowance change from %s",
      async (_label, allowance, steps) => {
        const chain = buildSubscriptionChain({ initial: { allowance }, refusesNonzeroAllowanceChange: true });
        const plan = buildPlan();

        const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
          payer: EOA,
          plan,
          paymentConfirmed: false,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        });

        expect(chain.wallet.sendCalls.mock.calls[0][0].calls).toEqual(expectedBatchCalls(steps, plan.staged));
        expect(outcome).toEqual({ kind: "completed", block: FIRST_RECEIPT_BLOCK, payment: BATCH_PAYMENT });
      },
    );

    /** A setup that is complete on chain asks the wallet nothing. */
    it("completes with no request when every step is on chain", async () => {
      const chain = buildSubscriptionChain({
        initial: { ...APPROVED_AND_CAPPED, commitment: [STAGED_COMMITMENT, 1n] },
      });

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: true,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      });

      expect(outcome).toEqual({ kind: "completed", block: 10n, payment: null });
      expect(chain.wallet.sendCalls).not.toHaveBeenCalled();
    });

    /** Each stop reason ends the setup before the batch request. */
    it.each([
      ["an aborted signal", "cancelled"],
      ["a wallet on another chain", "wallet_on_other_chain"],
      ["a wallet on another account", "wallet_on_other_account"],
    ] as const)("stops before the batch request for %s", async (_label, reason) => {
      const chain = buildSubscriptionChain();
      if (reason === "wallet_on_other_chain") chain.wallet.getChainId.mockResolvedValue(137);
      if (reason === "wallet_on_other_account") chain.wallet.getAddresses.mockResolvedValue([PAYEE]);
      const onRequested = vi.fn();

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        signal: reason === "cancelled" ? AbortSignal.abort() : undefined,
        onRequested,
      });

      expect(outcome).toEqual({ kind: "stopped_before_request", reason });
      expect(chain.wallet.sendCalls).not.toHaveBeenCalled();
      expect(onRequested).not.toHaveBeenCalled();
    });

    /** A wallet client that saw the signal aborted before it asked the wallet stops the setup. */
    it("stops when the wallet client reports the request cancelled", async () => {
      const chain = buildSubscriptionChain({ batch: { sendError: new OwnerRequestCancelledError() } });

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        signal: new AbortController().signal,
      });

      expect(outcome).toEqual({ kind: "stopped_before_request", reason: "cancelled" });
    });

    /** The deadline of the attestation is the last check before a batch that holds the commit. */
    it("checks the deadline after the identity reads of a batch with the commit", async () => {
      const chain = buildSubscriptionChain();
      const staged = buildStaged();
      chain.wallet.getChainId.mockImplementation(async () => {
        vi.setSystemTime((staged.attestationValidUntilUnixSeconds + 1) * 1000);
        return 31337;
      });
      try {
        const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
          payer: EOA,
          plan: buildPlan({ staged }),
          paymentConfirmed: false,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        });

        expect(outcome).toEqual({ kind: "attestation_lapsed" });
      } finally {
        vi.useRealTimers();
      }
      expect(chain.wallet.sendCalls).not.toHaveBeenCalled();
    });

    /** The batch leaves the payer time for its prompt: inside the margin it asks nothing, outside it asks for the batch. */
    it.each([
      ["just inside the margin", 0, "attestation_lapsed", 0],
      ["just outside the margin", 1, "completed", 1],
    ] as const)(
      "treats an attestation %s before its deadline as lapsed or live",
      async (_label, extra, kind, requests) => {
        const chain = buildSubscriptionChain({ initial: APPROVED_AND_CAPPED });
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          vi.setSystemTime(new Date("2026-11-20T12:00:00Z"));
          const now = Math.floor(Date.now() / 1000);
          const staged = buildStaged(now + ERC20_ALLOW_SUBSCRIPTION_ATTESTATION_MARGIN_SECONDS + extra);

          const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
            payer: EOA,
            plan: buildPlan({ staged }),
            paymentConfirmed: true,
            lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
          });

          expect(outcome.kind).toBe(kind);
        } finally {
          vi.useRealTimers();
        }
        expect(chain.wallet.sendCalls).toHaveBeenCalledTimes(requests);
      },
    );

    /** Another document on chain stops the setup before the batch request. */
    it("stops on a chain commitment that the plan does not expect", async () => {
      const chain = buildSubscriptionChain({ initial: { commitment: [OTHER_COMMITMENT, 3n] } });

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      });

      expect(outcome).toEqual({
        kind: "unexpected_commitment",
        commitment: { hash: OTHER_COMMITMENT, version: 3 },
        payment: null,
      });
      expect(chain.wallet.sendCalls).not.toHaveBeenCalled();
    });

    /** A refusal before acceptance, other than the payer's rejection, lets the page fall back to the steps. */
    it.each([4100, 4200, -32601, -32602, 5700, 5710, 5740, 5750, 5760])(
      "answers batch_refused for a refusal with code %s",
      async (code) => {
        const chain = buildSubscriptionChain({
          batch: { sendError: new Error("the request failed", { cause: buildWalletError("refused", code) }) },
        });
        const onSubmitted = vi.fn();

        const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
          payer: EOA,
          plan: buildPlan(),
          paymentConfirmed: false,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
          onSubmitted,
        });

        expect(outcome).toEqual({ kind: "batch_refused", code });
        expect(chain.wallet.getCallsStatus).not.toHaveBeenCalled();
        expect(onSubmitted).not.toHaveBeenCalled();
      },
    );

    /** A wallet client with no batch methods has no batch, and the setup reads nothing. */
    it("answers batch_refused for a wallet client with no batch methods", async () => {
      const chain = buildSubscriptionChain();
      Reflect.deleteProperty(chain.wallet, "sendCalls");

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      });

      expect(outcome).toEqual({ kind: "batch_refused", code: null });
      expect(chain.publicClient.getBlockNumber).not.toHaveBeenCalled();
    });

    /** A rejection by the payer stays the wallet's own error. */
    it("rejects with the wallet's error when the payer rejects the batch", async () => {
      const rejection = buildWalletError("User rejected the request.", 4001);
      const chain = buildSubscriptionChain({ batch: { sendError: rejection } });

      await expect(
        chain.client.setUpErc20AllowSubscriptionInBatch({
          payer: EOA,
          plan: buildPlan(),
          paymentConfirmed: false,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        }),
      ).rejects.toBe(rejection);
      expect(chain.wallet.getCallsStatus).not.toHaveBeenCalled();
    });

    /** A failure that does not prove a refusal can hide an accepted batch, so the setup reads its status. */
    it("reads the status after a failure that does not prove a refusal", async () => {
      const chain = buildSubscriptionChain();
      const accept = chain.wallet.sendCalls.getMockImplementation();
      chain.wallet.sendCalls.mockImplementationOnce(async (args, options) => {
        await accept?.(args, options);
        throw new Error("the reply was lost");
      });
      const onSubmitted = vi.fn();

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        onSubmitted,
      });

      expect(outcome).toEqual({ kind: "completed", block: FIRST_RECEIPT_BLOCK, payment: BATCH_PAYMENT });
      expect(chain.wallet.getCallsStatus).toHaveBeenCalledWith({ id: requestedBatchId(chain) });
      expect(onSubmitted).not.toHaveBeenCalled();
    });

    /** With the proof and a step absent, the page goes on with the steps and sends no transfer. */
    it("answers steps_absent with the payment when a later step did not land", async () => {
      const chain = buildSubscriptionChain({ batch: { landedSteps: ["payment"], statusCodes: [600], atomic: false } });

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      });

      expect(outcome).toEqual({
        kind: "steps_absent",
        block: FIRST_RECEIPT_BLOCK,
        payment: BATCH_PAYMENT,
        absentSteps: ["approve", "cap", "commit"],
      });
    });

    /** A complete failure of an atomic batch with no proof means that nothing landed. */
    it("answers nothing_landed for an atomic batch that failed completely", async () => {
      const chain = buildSubscriptionChain({ batch: { landedSteps: [], statusCodes: [500] } });

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      });

      expect(outcome).toEqual({ kind: "nothing_landed", batchId: requestedBatchId(chain) });
    });

    /** Each case with no definite result is unknown, never "not paid". */
    it.each([
      ["a complete failure that is not atomic", { landedSteps: [], statusCodes: [500], atomic: false }],
      ["a success with no proof", { landedSteps: [], statusCodes: [200] }],
      ["a status that cannot be read", { statusError: new Error("the wallet is offline") }],
    ] as const)("answers unknown for %s", async (_label, batch) => {
      const chain = buildSubscriptionChain({ batch });

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      });

      expect(outcome).toEqual({ kind: "unknown", batchId: requestedBatchId(chain) });
    });

    /** A wallet that answers EIP-5792 code 5730 does not know the identifier: still no definite result. */
    it("answers unknown_to_wallet for an identifier that the wallet does not know", async () => {
      const chain = buildSubscriptionChain({ batch: { statusError: buildWalletError("unknown bundle id", 5730) } });

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      });

      expect(outcome).toEqual({ kind: "unknown_to_wallet", batchId: requestedBatchId(chain) });
    });

    /** The wallet's word is not proof: the node's own receipt of the claimed transaction must hold the transfer. */
    it.each([
      ["a receipt that the node does not know yet", "receipt_unknown_to_node", "pending"],
      ["a receipt that the node knows with no transfer", "receipt_without_transfer", "unknown"],
    ] as const)("answers no proven payment for %s", async (_label, fabricatedProof, kind) => {
      const chain = buildSubscriptionChain({ batch: { landedSteps: [], statusCodes: [200], fabricatedProof } });

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      });

      expect(outcome).toEqual({ kind, batchId: requestedBatchId(chain) });
      expect(chain.publicClient.getTransactionReceipt).toHaveBeenCalledWith({ hash: txHashOfSend(1) });
    });

    /** A real payment in a block below the tip at the request is an older payment, not the payment of this batch. */
    it.each([
      ["a success", 200],
      ["an atomic complete failure", 500],
    ] as const)(
      "answers unknown for %s whose proven receipt is below the lowest payment block",
      async (_label, code) => {
        const chain = buildSubscriptionChain({ batch: { landedSteps: ["payment"], statusCodes: [code] } });

        const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
          payer: EOA,
          plan: buildPlan(),
          paymentConfirmed: false,
          lowestPaymentBlock: FIRST_RECEIPT_BLOCK + 1n,
        });

        expect(outcome).toEqual({ kind: "unknown", batchId: requestedBatchId(chain) });
        expect(chain.publicClient.getTransactionReceipt).toHaveBeenCalledWith({ hash: txHashOfSend(1) });
      },
    );

    /** A failed read of the setup state after the proof keeps the proof of the payment. */
    it("answers setup_state_unread with the payment when the read after the proof fails", async () => {
      const chain = buildSubscriptionChain();
      const accept = chain.wallet.sendCalls.getMockImplementation();
      chain.wallet.sendCalls.mockImplementationOnce(async (args, options) => {
        const answer = await accept?.(args, options);
        vi.mocked(chain.publicClient.readContract).mockRejectedValue(new Error("the read timed out"));
        return answer ?? { id: args.id };
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      });

      expect(outcome).toEqual({ kind: "setup_state_unread", payment: BATCH_PAYMENT });
      warn.mockRestore();
    });

    /** After the wallet accepted the batch, no node error rejects, also one with the code of a rejection by the payer. */
    it("answers unknown with the identifier when the node's receipt read of the payment fails", async () => {
      const chain = buildSubscriptionChain();
      vi.mocked(chain.publicClient.getTransactionReceipt!).mockRejectedValue(
        Object.assign(new Error("User rejected the request."), { code: 4001 }),
      );
      const onSubmitted = vi.fn();

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: false,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        onSubmitted,
      });

      expect(onSubmitted).toHaveBeenCalledOnce();
      expect(outcome).toEqual({ kind: "unknown", batchId: requestedBatchId(chain) });
    });

    /** A failed read of the setup state after a final batch with no payment is no rejection either. */
    it("answers unknown with the identifier when the read after a final batch with no payment fails", async () => {
      const chain = buildSubscriptionChain();
      const accept = chain.wallet.sendCalls.getMockImplementation();
      chain.wallet.sendCalls.mockImplementationOnce(async (args, options) => {
        const answer = await accept?.(args, options);
        vi.mocked(chain.publicClient.readContract).mockRejectedValue(new Error("the read timed out"));
        return answer ?? { id: args.id };
      });

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: true,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      });

      expect(outcome).toEqual({ kind: "unknown", batchId: requestedBatchId(chain) });
    });

    /** The status is read again while it is pending, and the wallet's own identifier is the one read. */
    it("waits while the batch is pending, under the identifier that the wallet answered", async () => {
      const chain = buildSubscriptionChain({ batch: { statusCodes: [100, 100, 200], answeredId: "0xabc" } });
      const onSubmitted = vi.fn();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const settled = chain.client.setUpErc20AllowSubscriptionInBatch({
          payer: EOA,
          plan: buildPlan(),
          paymentConfirmed: false,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
          onSubmitted,
        });
        await vi.advanceTimersByTimeAsync(10_000);

        expect(await settled).toEqual({ kind: "completed", block: FIRST_RECEIPT_BLOCK, payment: BATCH_PAYMENT });
      } finally {
        vi.useRealTimers();
      }
      expect(onSubmitted.mock.calls).toEqual([["0xabc"]]);
      expect(chain.wallet.getCallsStatus.mock.calls).toEqual([[{ id: "0xabc" }], [{ id: "0xabc" }], [{ id: "0xabc" }]]);
    });

    /** A batch still pending at the end of the wait is pending, and the page reads it again later. */
    it("answers pending when the batch is still pending at the end of the wait", async () => {
      const chain = buildSubscriptionChain({ batch: { statusCodes: [100] } });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const settled = chain.client.setUpErc20AllowSubscriptionInBatch({
          payer: EOA,
          plan: buildPlan(),
          paymentConfirmed: false,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        });
        await vi.advanceTimersByTimeAsync(200_000);

        expect(await settled).toEqual({ kind: "pending", batchId: requestedBatchId(chain) });
      } finally {
        vi.useRealTimers();
      }
    });

    /** A status read that never answers cannot hold the setup open: at the end of the wait the result is unknown. */
    it("answers unknown when a status read never answers", async () => {
      const chain = buildSubscriptionChain();
      chain.wallet.getCallsStatus.mockImplementation(() => new Promise(() => {}));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const settled = chain.client.setUpErc20AllowSubscriptionInBatch({
          payer: EOA,
          plan: buildPlan(),
          paymentConfirmed: false,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        });
        await vi.advanceTimersByTimeAsync(200_000);

        expect(await settled).toEqual({ kind: "unknown", batchId: requestedBatchId(chain) });
      } finally {
        vi.useRealTimers();
      }
    });

    /** A batch with no payment moves no money, so the chain state decides after any final status. */
    it.each([
      ["a success", { statusCodes: [200] }, { kind: "completed", block: FIRST_RECEIPT_BLOCK, payment: null }],
      [
        "a complete failure",
        { landedSteps: [], statusCodes: [500] },
        { kind: "steps_absent", block: 11n, payment: null, absentSteps: ["approve", "cap", "commit"] },
      ],
    ] as const)("lets the chain decide after %s of a batch with no payment", async (_label, batch, expected) => {
      const chain = buildSubscriptionChain({ batch });

      const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
        payer: EOA,
        plan: buildPlan(),
        paymentConfirmed: true,
        lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
      });

      expect(chain.events[1]).toBe("batch approve,cap,commit");
      expect(outcome).toEqual(expected);
    });

    /** The batch holds the calls of the plan that the setup checked, also when the caller changes its object meanwhile. */
    it.each(PLAN_MUTATIONS)(
      "sends the checked plan in the batch when the caller changes %s during the first read",
      async (_, mutate) => {
        const chain = buildSubscriptionChain();
        const plan = buildPlan({ cap: { ...CAP } });
        const checked = structuredClone(plan);
        mutateAtFirstChainRead(chain.publicClient, () => mutate(plan));

        const outcome = await chain.client.setUpErc20AllowSubscriptionInBatch({
          payer: EOA,
          plan,
          paymentConfirmed: false,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        });

        expect(chain.wallet.sendCalls.mock.calls.map(([request]) => request.calls)).toEqual([
          expectedBatchCalls(STEPS, checked.staged),
        ]);
        expect(outcome).toEqual({ kind: "completed", block: FIRST_RECEIPT_BLOCK, payment: BATCH_PAYMENT });
      },
    );

    describe("readErc20AllowSubscriptionBatchResult", () => {
      /** Sends the batch of a fresh setup as an earlier page did, and answers its identifier. */
      async function sendEarlierBatch(chain: ReturnType<typeof buildSubscriptionChain>, steps = STEPS) {
        const id = "0x5792";
        await chain.wallet.sendCalls({
          account: EOA,
          calls: expectedBatchCalls(steps, buildPlan().staged),
          id,
          forceAtomic: true,
        });
        chain.wallet.sendCalls.mockClear();
        return id;
      }

      /** The result of an earlier batch is read with one status read and no wallet request. */
      it("classifies an earlier batch with no wallet request", async () => {
        const chain = buildSubscriptionChain();
        const batchId = await sendEarlierBatch(chain);

        const result = await chain.client.readErc20AllowSubscriptionBatchResult({
          payer: EOA,
          plan: buildPlan(),
          batchId,
          batchHoldsPayment: true,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        });

        expect(result).toEqual({ kind: "completed", block: FIRST_RECEIPT_BLOCK, payment: BATCH_PAYMENT });
        expect(chain.wallet.getCallsStatus.mock.calls).toEqual([[{ id: batchId }]]);
        expect(chain.wallet.sendCalls).not.toHaveBeenCalled();
        expect(chain.wallet.sendTransaction).not.toHaveBeenCalled();
      });

      /** The result follows the plan that the read checked, also when the caller changes its object meanwhile. */
      it.each(PLAN_MUTATIONS)(
        "answers the result of the checked plan when the caller changes %s during the first read",
        async (_, mutate) => {
          const chain = buildSubscriptionChain();
          const batchId = await sendEarlierBatch(chain);
          const plan = buildPlan({ cap: { ...CAP } });
          mutateAtFirstChainRead(chain.publicClient, () => mutate(plan));

          const result = await chain.client.readErc20AllowSubscriptionBatchResult({
            payer: EOA,
            plan,
            batchId,
            batchHoldsPayment: true,
            lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
          });

          expect(result).toEqual({ kind: "completed", block: FIRST_RECEIPT_BLOCK, payment: BATCH_PAYMENT });
        },
      );

      /** Each rule applies to an earlier batch as to a new one, with one status read. */
      it.each([
        ["pending", { statusCodes: [100] }, "pending"],
        ["an atomic complete failure", { landedSteps: [], statusCodes: [500] }, "nothing_landed"],
        ["a status that cannot be read", { statusError: new Error("unknown bundle id") }, "unknown"],
        [
          "an identifier that the wallet does not know",
          { statusError: buildWalletError("unknown bundle id", 5730) },
          "unknown_to_wallet",
        ],
      ] as const)("answers %s", async (_label, batch, kind) => {
        const chain = buildSubscriptionChain({ batch });
        const batchId = await sendEarlierBatch(chain);

        const result = await chain.client.readErc20AllowSubscriptionBatchResult({
          payer: EOA,
          plan: buildPlan(),
          batchId,
          batchHoldsPayment: true,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        });

        expect(result).toEqual({ kind, batchId });
        expect(chain.wallet.getCallsStatus).toHaveBeenCalledOnce();
      });

      /** A wallet client that cannot read a calls status leaves the result unknown. */
      it("answers unknown for a wallet client with no status reader", async () => {
        const chain = buildSubscriptionChain();
        Reflect.deleteProperty(chain.wallet, "getCallsStatus");

        const result = await chain.client.readErc20AllowSubscriptionBatchResult({
          payer: EOA,
          plan: buildPlan(),
          batchId: "0x5792",
          batchHoldsPayment: true,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        });

        expect(result).toEqual({ kind: "unknown", batchId: "0x5792" });
      });

      /** A status read that never answers ends as unknown at its own bound. */
      it("answers unknown when the status read never answers", async () => {
        const chain = buildSubscriptionChain();
        chain.wallet.getCallsStatus.mockImplementation(() => new Promise(() => {}));
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        try {
          const settled = chain.client.readErc20AllowSubscriptionBatchResult({
            payer: EOA,
            plan: buildPlan(),
            batchId: "0x5792",
            batchHoldsPayment: true,
            lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
          });
          await vi.advanceTimersByTimeAsync(200_000);

          expect(await settled).toEqual({ kind: "unknown", batchId: "0x5792" });
        } finally {
          vi.useRealTimers();
        }
      });

      /** An earlier batch with no payment is decided by the chain state. */
      it("lets the chain decide for an earlier batch with no payment", async () => {
        const chain = buildSubscriptionChain();
        const batchId = await sendEarlierBatch(chain, ["approve", "cap", "commit"]);

        const result = await chain.client.readErc20AllowSubscriptionBatchResult({
          payer: EOA,
          plan: buildPlan(),
          batchId,
          batchHoldsPayment: false,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        });

        expect(result).toEqual({ kind: "completed", block: FIRST_RECEIPT_BLOCK, payment: null });
      });

      /** An earlier batch counts the payment only by the node's own receipt of the claimed transaction. */
      it.each([
        ["a receipt that the node does not know yet", "receipt_unknown_to_node", "pending"],
        ["a receipt that the node knows with no transfer", "receipt_without_transfer", "unknown"],
      ] as const)("answers no proven payment for %s", async (_label, fabricatedProof, kind) => {
        const chain = buildSubscriptionChain({ batch: { landedSteps: [], statusCodes: [200], fabricatedProof } });
        const batchId = await sendEarlierBatch(chain);

        const result = await chain.client.readErc20AllowSubscriptionBatchResult({
          payer: EOA,
          plan: buildPlan(),
          batchId,
          batchHoldsPayment: true,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        });

        expect(result).toEqual({ kind, batchId });
      });

      /** An earlier batch whose status names a real payment below the tip at its request has no proof. */
      it.each([
        ["a success", 200],
        ["an atomic complete failure", 500],
      ] as const)(
        "answers unknown for %s whose proven receipt is below the lowest payment block",
        async (_label, code) => {
          const chain = buildSubscriptionChain({ batch: { landedSteps: ["payment"], statusCodes: [code] } });
          const batchId = await sendEarlierBatch(chain);

          const result = await chain.client.readErc20AllowSubscriptionBatchResult({
            payer: EOA,
            plan: buildPlan(),
            batchId,
            batchHoldsPayment: true,
            lowestPaymentBlock: FIRST_RECEIPT_BLOCK + 1n,
          });

          expect(result).toEqual({ kind: "unknown", batchId });
        },
      );

      /** A failed read of the setup state after the proof keeps the proof of the payment. */
      it("answers setup_state_unread with the payment when the read after the proof fails", async () => {
        const chain = buildSubscriptionChain();
        const batchId = await sendEarlierBatch(chain);
        vi.mocked(chain.publicClient.readContract).mockRejectedValue(new Error("the read timed out"));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        const result = await chain.client.readErc20AllowSubscriptionBatchResult({
          payer: EOA,
          plan: buildPlan(),
          batchId,
          batchHoldsPayment: true,
          lowestPaymentBlock: TIP_BLOCK_AT_REQUEST,
        });

        expect(result).toEqual({ kind: "setup_state_unread", payment: BATCH_PAYMENT });
        warn.mockRestore();
      });
    });
  });

  describe("readWalletAtomicBatchSupport", () => {
    /** Only `supported` and `ready` mean an atomic batch; each other answer means no batch. */
    it.each([
      ["supported", { atomic: { status: "supported" } }, true],
      ["ready", { atomic: { status: "ready" } }, true],
      ["unsupported", { atomic: { status: "unsupported" } }, false],
      ["no atomic capability", { paymasterService: { supported: true } }, false],
      ["a status that is not text", { atomic: { status: 1 } }, false],
      ["no answer", null, false],
    ] as const)("answers %s with %s", async (_label, capabilities, supported) => {
      const chain = buildSubscriptionChain();
      chain.wallet.getCapabilities.mockResolvedValue(capabilities);

      await expect(chain.client.readWalletAtomicBatchSupport(EOA)).resolves.toBe(supported);
      expect(chain.wallet.getCapabilities).toHaveBeenCalledWith({ account: EOA, chainId: 31337 });
    });

    /** A failed read and a wallet client with no capability reader mean no batch, and nothing rejects. */
    it("answers false for a failed read and for a wallet client with no capability reader", async () => {
      const failing = buildSubscriptionChain();
      failing.wallet.getCapabilities.mockRejectedValue(new Error("method not found"));
      const absent = buildSubscriptionChain();
      Reflect.deleteProperty(absent.wallet, "getCapabilities");

      await expect(failing.client.readWalletAtomicBatchSupport(EOA)).resolves.toBe(false);
      await expect(absent.client.readWalletAtomicBatchSupport(EOA)).resolves.toBe(false);
    });
  });
});

describe("reads of an earlier payment", () => {
  const PAYEE = `0x${"44".repeat(20)}` as Hex;
  /** The amount of the stored payment: 10 USDC in base units. */
  const AMOUNT = 10_000_000n;
  /** The stored payment, as the page's record names it, provable from {@link RECEIPT_BLOCK}. */
  const STORED_PAYMENT = { token: USDC, payer: EOA, payee: PAYEE, amount: AMOUNT, lowestPaymentBlock: RECEIPT_BLOCK };

  /** The log that `token` emits for `Transfer(from, to, amount)`, at `blockNumber` and `logIndex`, in transaction `txHash`. */
  function buildTransferLog(
    options: { amount?: bigint; from?: Hex; blockNumber?: bigint; logIndex?: number; txHash?: Hex } = {},
  ) {
    return {
      address: USDC,
      topics: [toEventSelector("Transfer(address,address,uint256)"), pad(options.from ?? EOA), pad(PAYEE)],
      data: numberToHex(options.amount ?? AMOUNT, { size: 32 }),
      blockNumber: options.blockNumber ?? RECEIPT_BLOCK,
      logIndex: options.logIndex ?? 0,
      transactionHash: options.txHash ?? OWNER_TX_HASH,
      removed: false,
    };
  }

  /**
   * A client whose chain answers the earlier-payment readers with `readers`,
   * and a wallet that must stay unasked. `getTransaction` answers a mined
   * transaction unless `readers` replaces it; the other readers are absent
   * unless `readers` names them.
   */
  function makeReadClient(
    readers: Partial<Pick<AnafiPublicClient, "getTransactionReceipt" | "getTransaction" | "getLogs">>,
  ) {
    const publicClient: AnafiPublicClient = {
      ...buildFakeSafePublicClient(),
      getTransaction: vi.fn().mockResolvedValue({ hash: OWNER_TX_HASH, blockNumber: RECEIPT_BLOCK }),
      ...readers,
    };
    const { client, wallet } = makeClient(publicClient, makeSpyRoutedFetch({}));
    return { client, wallet, publicClient };
  }

  describe("readErc20PaymentTransactionState", () => {
    /** A successful receipt with the transfer event proves the payment, with the mined hash and block. */
    it("answers paid for a receipt that holds the transfer event", async () => {
      const { client, wallet } = makeReadClient({
        getTransactionReceipt: vi.fn().mockResolvedValue({
          status: "success",
          transactionHash: OWNER_TX_HASH,
          logs: [buildTransferLog()],
          blockNumber: RECEIPT_BLOCK,
        }),
      });

      await expect(
        client.readErc20PaymentTransactionState({ ...STORED_PAYMENT, txHash: OWNER_TX_HASH }),
      ).resolves.toEqual({ kind: "paid", txHash: OWNER_TX_HASH, blockNumber: RECEIPT_BLOCK });
      expect(wallet.sendTransaction).not.toHaveBeenCalled();
      expect(wallet.signTypedData).not.toHaveBeenCalled();
    });

    /** A reverted receipt and a successful receipt with no exact transfer are their own results. */
    it.each([
      ["reverted", "reverted", [buildTransferLog()]],
      ["mined_without_transfer", "success", []],
      ["mined_without_transfer", "success", [buildTransferLog({ amount: AMOUNT - 1n })]],
    ] as const)("answers %s for a %s receipt that holds no proof", async (kind, status, logs) => {
      const { client } = makeReadClient({
        getTransactionReceipt: vi.fn().mockResolvedValue({
          status,
          transactionHash: OWNER_TX_HASH,
          logs,
          blockNumber: RECEIPT_BLOCK,
        }),
      });

      await expect(
        client.readErc20PaymentTransactionState({ ...STORED_PAYMENT, txHash: OWNER_TX_HASH }),
      ).resolves.toEqual({ kind, txHash: OWNER_TX_HASH });
    });

    /** A receipt below the lowest payment block proves nothing about the stored payment, whatever it holds. */
    it("answers receipt_below_lowest_block for a receipt below the lowest payment block", async () => {
      const { client } = makeReadClient({
        getTransactionReceipt: vi.fn().mockResolvedValue({
          status: "success",
          transactionHash: OWNER_TX_HASH,
          logs: [buildTransferLog()],
          blockNumber: RECEIPT_BLOCK,
        }),
      });

      await expect(
        client.readErc20PaymentTransactionState({
          ...STORED_PAYMENT,
          txHash: OWNER_TX_HASH,
          lowestPaymentBlock: RECEIPT_BLOCK + 1n,
        }),
      ).resolves.toEqual({ kind: "receipt_below_lowest_block", txHash: OWNER_TX_HASH, blockNumber: RECEIPT_BLOCK });
    });

    /** A transaction that the node knows with no receipt is still pending. */
    it("answers pending for a known transaction with no receipt", async () => {
      const getTransaction = vi.fn().mockResolvedValue({ hash: OWNER_TX_HASH, blockNumber: null });
      const { client } = makeReadClient({
        getTransactionReceipt: vi.fn().mockRejectedValue(new TransactionReceiptNotFoundError({ hash: OWNER_TX_HASH })),
        getTransaction,
      });

      await expect(
        client.readErc20PaymentTransactionState({ ...STORED_PAYMENT, txHash: OWNER_TX_HASH }),
      ).resolves.toEqual({ kind: "pending" });
      expect(getTransaction).toHaveBeenCalledWith({ hash: OWNER_TX_HASH });
    });

    /** A replaced transaction never gets a receipt, and the node can forget it. */
    it("answers not_found for a transaction that the node does not know", async () => {
      const { client } = makeReadClient({
        getTransactionReceipt: vi.fn().mockRejectedValue(new TransactionReceiptNotFoundError({ hash: OWNER_TX_HASH })),
        getTransaction: vi.fn().mockRejectedValue(new TransactionNotFoundError({ hash: OWNER_TX_HASH })),
      });

      await expect(
        client.readErc20PaymentTransactionState({ ...STORED_PAYMENT, txHash: OWNER_TX_HASH }),
      ).resolves.toEqual({ kind: "not_found" });
    });

    /** A failed read is not an answer about the transaction, so it rejects. */
    it.each([
      ["the receipt read", { getTransactionReceipt: vi.fn().mockRejectedValue(new Error("fetch failed")) }],
      [
        "the transaction read",
        {
          getTransactionReceipt: vi
            .fn()
            .mockRejectedValue(new TransactionReceiptNotFoundError({ hash: OWNER_TX_HASH })),
          getTransaction: vi.fn().mockRejectedValue(new Error("fetch failed")),
        },
      ],
    ] as const)("rejects when %s fails", async (_label, readers) => {
      const { client } = makeReadClient(readers);

      await expect(
        client.readErc20PaymentTransactionState({ ...STORED_PAYMENT, txHash: OWNER_TX_HASH }),
      ).rejects.toThrow("fetch failed");
    });

    /** The result names the mined transaction, so a receipt that names none is refused, as in the payment. */
    it("rejects a receipt with no transaction hash", async () => {
      const { client } = makeReadClient({
        getTransactionReceipt: vi.fn().mockResolvedValue({
          status: "success",
          logs: [buildTransferLog()],
          blockNumber: RECEIPT_BLOCK,
        }),
      });

      await expect(
        client.readErc20PaymentTransactionState({ ...STORED_PAYMENT, txHash: OWNER_TX_HASH }),
      ).rejects.toThrow("transactionHash");
    });

    /** A public client with no transaction readers cannot answer. */
    it("refuses a public client with no transaction readers", async () => {
      const { client } = makeReadClient({});

      await expect(
        client.readErc20PaymentTransactionState({ ...STORED_PAYMENT, txHash: OWNER_TX_HASH }),
      ).rejects.toThrow("this public client cannot read transactions and receipts");
    });
  });

  describe("scanErc20PaymentTransfers", () => {
    /** A second transaction of the payment. */
    const OTHER_TX_HASH = `0x${"79".repeat(32)}` as Hex;

    /** The scan asks for the token's `Transfer(payer, payee)` logs and keeps only the exact amount, oldest first. */
    it("lists each exact transfer from the block to the tip, oldest first", async () => {
      const getLogs = vi
        .fn()
        .mockResolvedValue([
          buildTransferLog({ blockNumber: 105n, logIndex: 1, txHash: OTHER_TX_HASH }),
          buildTransferLog({ blockNumber: 103n, logIndex: 4 }),
          buildTransferLog({ blockNumber: 104n, amount: AMOUNT + 1n }),
          buildTransferLog({ blockNumber: 104n, from: PAYEE }),
          { ...buildTransferLog({ blockNumber: 104n }), removed: true },
          buildTransferLog({ blockNumber: 105n, logIndex: 0 }),
        ]);
      const { client, publicClient, wallet } = makeReadClient({ getLogs });
      vi.mocked(publicClient.getBlockNumber).mockResolvedValue(110n);

      await expect(client.scanErc20PaymentTransfers({ ...STORED_PAYMENT, fromBlock: 100n })).resolves.toEqual({
        transfers: [
          { txHash: OWNER_TX_HASH, blockNumber: 103n, logIndex: 4 },
          { txHash: OWNER_TX_HASH, blockNumber: 105n, logIndex: 0 },
          { txHash: OTHER_TX_HASH, blockNumber: 105n, logIndex: 1 },
        ],
        toBlock: 110n,
        reachedTip: true,
      });
      expect(getLogs.mock.calls).toEqual([
        [
          {
            address: USDC,
            event: ERC20_TRANSFER_EVENT_ABI,
            args: { from: EOA, to: PAYEE },
            fromBlock: 100n,
            toBlock: 110n,
          },
        ],
      ]);
      expect(vi.mocked(publicClient.getBlockNumber).mock.calls).toEqual([[{ cacheTime: 0 }]]);
      expect(wallet.sendTransaction).not.toHaveBeenCalled();
    });

    /** A tip beyond the limit ends the scan at the limit, and the result says that the tip was not reached. */
    it("stops at the block limit when the tip is farther", async () => {
      const getLogs = vi.fn().mockResolvedValue([]);
      const { client, publicClient } = makeReadClient({ getLogs });
      vi.mocked(publicClient.getBlockNumber).mockResolvedValue(100n + ERC20_PAYMENT_TRANSFER_SCAN_MAX_BLOCKS * 3n);

      await expect(client.scanErc20PaymentTransfers({ ...STORED_PAYMENT, fromBlock: 100n })).resolves.toEqual({
        transfers: [],
        toBlock: 100n + ERC20_PAYMENT_TRANSFER_SCAN_MAX_BLOCKS - 1n,
        reachedTip: false,
      });
      expect(getLogs.mock.calls[0][0]).toMatchObject({
        fromBlock: 100n,
        toBlock: 100n + ERC20_PAYMENT_TRANSFER_SCAN_MAX_BLOCKS - 1n,
      });
    });

    /** A start above the tip has nothing to scan yet. */
    it("reads no logs for a start above the tip", async () => {
      const getLogs = vi.fn();
      const { client, publicClient } = makeReadClient({ getLogs });
      vi.mocked(publicClient.getBlockNumber).mockResolvedValue(99n);

      await expect(client.scanErc20PaymentTransfers({ ...STORED_PAYMENT, fromBlock: 100n })).resolves.toEqual({
        transfers: [],
        toBlock: 99n,
        reachedTip: true,
      });
      expect(getLogs).not.toHaveBeenCalled();
    });

    /** A log with a malformed field is refused rather than read as no transfer. */
    it.each([
      ["no transaction hash", { transactionHash: null }],
      ["no block number", { blockNumber: null }],
      ["no log index", { logIndex: null }],
      ["data that is not hex", { data: 7 }],
    ] as const)("rejects a log with %s", async (_label, field) => {
      const { client, publicClient } = makeReadClient({
        getLogs: vi.fn().mockResolvedValue([{ ...buildTransferLog({ blockNumber: 103n }), ...field }]),
      });
      vi.mocked(publicClient.getBlockNumber).mockResolvedValue(110n);

      await expect(client.scanErc20PaymentTransfers({ ...STORED_PAYMENT, fromBlock: 100n })).rejects.toThrow(/log 0/);
    });

    /** A public client with no log reader cannot scan. */
    it("refuses a public client with no log reader", async () => {
      const { client } = makeReadClient({});

      await expect(client.scanErc20PaymentTransfers({ ...STORED_PAYMENT, fromBlock: 100n })).rejects.toThrow(
        "this public client cannot read logs",
      );
    });
  });
});
