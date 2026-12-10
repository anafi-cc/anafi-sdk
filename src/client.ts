import {
  bytesToHex,
  encodeFunctionData,
  hexToBytes,
  isAddress,
  isHex,
  size,
  slice,
  toEventSelector,
  zeroAddress,
} from "viem";
import {
  ANAFI_DSL_REGISTRY_ABI,
  ANAFI_REGISTRY_ABI,
  ERC20_TRANSFER_EVENT_ABI,
  SAFE_ABI,
  SAFE_EXECUTION_SUCCESS_EVENT_ABI,
  SAFE_PROXY_FACTORY_ABI,
} from "./abi";
import {
  accountMatchesSafeAdapter,
  classifyErc20AllowAccount as classifyErc20AllowAccountAtBlock,
  delegationAdapterOfKind,
  isEmptyCode,
  isServedErc20AllowAccountClass,
  readClassifiedAccountAdapter,
  readLiveConfiguredAdapters,
  type AdapterPublicClient,
  type DelegationAdapters,
  type Erc20AllowAccountClass,
} from "./adapters";
import { readAtBlock, resolveReadBlock, settleWithinBounds, type BlockReadOptions } from "./blockRead";
import {
  discoverAccounts as fetchAccountSuggestions,
  type AccountKind,
  type DiscoverAccountsResponse,
} from "./accounts";
import { getActivity, isOutboxTaskStatus, isOutboxTaskWithdrawalCause, type ActivityItem } from "./activity";
import {
  BackendRequestError,
  BackendResponseUnreadableError,
  DslStageRefusedError,
  RedemptionSkipOutcomeUnknownError,
  RedemptionSkipRefusedError,
} from "./backendErrors";
import {
  CONFIDENTIAL_CALL_REQUEST_INFO,
  openResponse,
  sealRequest,
  type ResponseSecret,
  type SealedResponse,
} from "./channel";
import { documentActionTokens } from "./document";
import { assertBytes32Hex, dslCommitment, dslStagePayload, DslStaleParentError } from "./dsl";
import {
  buildErc20AllowClearCapsCalldata,
  buildErc20AllowCommitTransaction,
  buildErc20AllowSetBlockedCalldata,
  buildErc20AllowSetCapsCalldata,
  buildErc20AllowSubscriptionCalls,
  buildErc20ApproveCalldata,
  ERC20_ALLOW_MIN_CAP_PERIOD_SECONDS,
  ERC20_ALLOW_SUBSCRIPTION_ATTESTATION_MARGIN_SECONDS,
  ERC20_ALLOW_UNLIMITED_ALLOWANCE,
  erc20AllowCapAfterSetCaps,
  Erc20AllowNotLiveError,
  type Erc20AllowNativeSwapTokenError,
  Erc20AllowStagedDocumentMismatchError,
  Erc20AllowSpentTokenUnnamedError,
  Erc20AllowSwapsNotServedError,
  type Erc20AllowSwapSupport,
  type Erc20AllowSwapSupportUnreadError,
  erc20AllowNotLiveReason,
  classifyErc20AllowSubscriptionBatchStatus,
  findErc20AllowDocumentRefusalFromActions,
  isExpectedErc20AllowSubscriptionCommitment,
  isUnlimitedErc20Allowance,
  readErc20AllowAllowances,
  readErc20AllowDelegation as readErc20AllowDelegationAtBlock,
  readErc20AllowDocumentTokensFromActions,
  readErc20AllowSwapSupport as readAdapterSwapSupport,
  type Erc20AllowCapEntry,
  type Erc20AllowCommitStep,
  type Erc20AllowDelegation,
  type Erc20AllowOwnerTransactionsResult,
  type Erc20AllowSubscriptionBatchOutcome,
  type Erc20AllowSubscriptionBatchResult,
  type Erc20AllowSubscriptionBatchStatusClass,
  type Erc20AllowSubscriptionCall,
  type Erc20AllowSubscriptionChainFacts,
  type Erc20AllowSubscriptionConfirmedStep,
  type Erc20AllowSubscriptionOutcome,
  type Erc20AllowSubscriptionPlan,
  type Erc20AllowSubscriptionStep,
  type ReadErc20AllowSubscriptionBatchResultParams,
  type SetUpErc20AllowSubscriptionInBatchParams,
  type SetUpErc20AllowSubscriptionParams,
  type StagedErc20AllowDsl,
  type StageErc20AllowDslParams,
} from "./erc20Allow";
import {
  buildErc20TransferCalldata,
  ERC20_PAYMENT_TRANSFER_SCAN_MAX_BLOCKS,
  logsHoldErc20Transfer,
  OwnerRequestCancelledError,
  type Erc20PaymentOutcome,
  type Erc20PaymentTransactionState,
  type Erc20PaymentTransfer,
  type Erc20PaymentTransferLocation,
  type Erc20PaymentTransferScan,
  type OwnerRequestStopReason,
  type ReadErc20PaymentTransactionStateParams,
  type ScanErc20PaymentTransfersParams,
  type SendErc20PaymentParams,
  type TransactionLog,
} from "./erc20Payment";
import {
  canonicalNotificationEmail,
  NotificationEmailNotVerifiedError,
  notificationEmailCodeSiweMessage,
  notificationEmailSealInfo,
  readNotificationEmailCodeRequestReply,
  readNotificationEmailCodeVerifyReply,
  type NotificationEmailCodeRequestReply,
  type NotificationEmailCodeVerifyReply,
} from "./notificationEmail";
import {
  type PayReceiptEmailOutcome,
  type PayReceiptEmailParams,
  payReceiptEmailRequestBody,
  readPayReceiptEmailReply,
} from "./payReceiptEmail";
import {
  fetchFeeTerms,
  fetchTestingRoutesEnabled,
  fetchWalletSponsorship,
  setTestingSponsorship,
  type FeeTerms,
  type WalletSponsorship,
} from "./fees";
import { renderSiweMessage } from "./siwe";
import {
  readRedemptionSkipRefusal,
  REDEMPTION_SKIP_REQUEST_TIMEOUT_MS,
  redemptionSkipSiweResourceUri,
  type RedemptionSkipResult,
} from "./redemptionSkip";
import {
  assertRecoveredTenantValid,
  assertRecoverResponseSignedByEngine,
  type RecoveredUserState,
  type RecoverResponsePayload,
} from "./recover";
import { responseRecord } from "./responseRecord";
import {
  buildSafeBatchTransaction,
  buildSafeCallTransaction,
  buildSafeDisableModuleLeg,
  buildSafeDslCommitLeg,
  buildSafeEnableModuleLeg,
  buildSafePreValidatedSignature,
  execTransactionCalldata,
  predictSafeAddress,
  previousSafeModule,
  safeSaltNonce,
  safeSetupInitializer,
  safeTxSigningHash,
  safeTxTypedData,
  SAFE_MODULE_LIST_SENTINEL,
  type SafeBatchLeg,
  type SafeTransaction,
} from "./safe";
import { dslSealInfo, type SealedEnvelope } from "./seal";
import {
  NETWORK_CHAIN_IDS,
  NETWORKS,
  type Erc20Token,
  type Hex,
  type DslStageWarning,
  type Network,
  type OnChainDsl,
  type RoutingToken,
} from "./types";

/** Framework contract addresses used independently of delegation adapters. */
export interface AnafiClientAddresses {
  anafiRegistry: Hex;
  dslRegistry: Hex;
  safe?: SafeLegAddresses;
}

/** Safe framework deployments that determine provisioning and batching. */
export interface SafeLegAddresses {
  /** The base singleton a provisioned Safe is created against. */
  singleton: Hex;
  /** The `SafeL2` singleton a provisioned Safe runs on every chain but chain id 1. */
  singletonL2: Hex;
  /** The `SafeToL2Setup` a provisioned Safe's `setup` delegatecalls to move onto `singletonL2`. */
  toL2Setup: Hex;
  proxyFactory: Hex;
  multiSend: Hex;
}

/** The viem public-client methods used by the SDK. */
export interface AnafiPublicClient extends AdapterPublicClient {
  /**
   * Resolves with the receipt of `hash` once this client's RPC returns it; rejects after `timeout` milliseconds.
   * When the wallet replaced the transaction, it calls `onReplaced` and resolves with the receipt of the replacement.
   * `checkReplacement: false` skips that replacement check, and the wait asks for the receipt of `hash` at each new block.
   */
  waitForTransactionReceipt(args: {
    hash: Hex;
    timeout?: number;
    checkReplacement?: boolean;
    onReplaced?: (replacement: unknown) => void;
  }): Promise<unknown>;
  /** The native balance of `address` in wei. */
  getBalance(args: { address: Hex }): Promise<bigint>;
  /** The receipt of `hash`, as viem's `getTransactionReceipt` answers it; it throws `TransactionReceiptNotFoundError` when the node has none. */
  getTransactionReceipt?(args: { hash: Hex }): Promise<unknown>;
  /** The transaction `hash`, as viem's `getTransaction` answers it; it throws `TransactionNotFoundError` when the node does not know it. */
  getTransaction?(args: { hash: Hex }): Promise<unknown>;
  /** The `Transfer` logs of `address` from `args.from` to `args.to` in the blocks `fromBlock` to `toBlock`, as viem's `getLogs` answers them. */
  getLogs?(args: {
    address: Hex;
    event: typeof ERC20_TRANSFER_EVENT_ABI;
    args: { from: Hex; to: Hex };
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<unknown[]>;
  /** The `ExecutionSuccess` logs of the Safe `address` in the blocks `fromBlock` to `toBlock`, as viem's `getLogs` answers them. */
  getLogs?(args: {
    address: Hex;
    event: typeof SAFE_EXECUTION_SUCCESS_EVENT_ABI;
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<unknown[]>;
}

/** The wallet methods the SDK uses: signatures for writes and SIWE sign-ins, the owner's own transactions, and the wallet's present account and chain. */
export interface AnafiWalletClient {
  signTypedData(data: unknown): Promise<Hex>;
  signMessage(args: { account: Hex; message: string }): Promise<Hex>;
  /**
   * Sends one transaction from `account`, the Safe owner's EOA or the ERC20Allow account, and returns its hash.
   * A wallet client that does its own asynchronous work before it asks the wallet checks `options.signal` after
   * that work and throws `OwnerRequestCancelledError` when it is aborted; one that asks the wallet at once can
   * ignore `options`.
   */
  sendTransaction(args: { account: Hex; to: Hex; data: Hex }, options?: { signal?: AbortSignal }): Promise<Hex>;
  /** The addresses that the wallet exposes now, the connected one first. */
  getAddresses?(): Promise<Hex[]>;
  /** The id of the chain that the wallet is on now. */
  getChainId?(): Promise<number>;
  /**
   * The EIP-5792 capabilities of the wallet for `account` on the chain
   * `chainId`, as viem's `getCapabilities` answers them. A wallet client
   * without it, or without `sendCalls` and `getCallsStatus`, has no batch.
   */
  getCapabilities?(args: { account: Hex; chainId: number }): Promise<unknown>;
  /**
   * Sends `calls` from `account` as one EIP-5792 batch under the identifier
   * `id`, with the atomic requirement, and answers `{ id }` once the wallet
   * accepted it. `options.signal` works as for `sendTransaction`.
   */
  sendCalls?(
    args: { account: Hex; calls: readonly { to: Hex; data: Hex }[]; id: string; forceAtomic: true },
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  /** The calls status of the batch `id`, as viem's `getCallsStatus` answers it. */
  getCallsStatus?(args: { id: string }): Promise<unknown>;
}

/** Complete chain and transport configuration for one SDK client. */
export interface AnafiClientConfig {
  backendUrl: string;
  chainId: number;
  /** The network whose chain identifier must equal `chainId`. Client construction rejects a mismatch. */
  network: Network;
  /** The page authority every SIWE prompt binds to; defaults to window.location.host. */
  siweDomain?: string;
  addresses: AnafiClientAddresses;
  delegationAdapters: DelegationAdapters;
  /** The chain's native coin, which an ERC20Allow document cannot send, sell or buy. */
  native: RoutingToken;
  /** The chain's ERC-20 table: how the SDK maps the tokens of a document to contracts. */
  erc20s: readonly Erc20Token[];
  publicClient: AnafiPublicClient;
  walletClient: AnafiWalletClient;
  /** The request implementation. Defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
}

/** Result of explicitly requesting a 1-of-1 Safe from wallet provisioning. */
export interface ProvisionWalletResult {
  aa: Hex;
  accountKind: AccountKind;
  kind: "deployed" | "already_deployed";
  txHash?: Hex;
  /** The block of the deploy's receipt; `null` when nothing was sent, or when a
   * relayed deploy's receipt did not arrive (see {@link waitForRelayedTransaction}). */
  confirmedBlock: bigint | null;
}

/** Result of a DSL commit, including the actual inner execution outcome. */
export interface DslCommitSubmitResult {
  txHash: Hex;
  /** `inner_reverted` exactly when the commit's {@link SafeOwnerExecResult.success} is `false`. */
  kind: "committed" | "inner_reverted";
  /** The commit's {@link SafeOwnerExecResult.confirmedBlock}. */
  confirmedBlock: bigint | null;
}

/**
 * Which Safe write a document is staged for:
 * - `arm` — the account's setup: a Safe with no code is provisioned first, and
 *   the commit enables the adapter in the same transaction while the Safe has
 *   not enabled it yet;
 * - `update` — a replacement document over an adapter the Safe has already
 *   enabled: the commit alone, the grant untouched.
 */
export type DslWrite = "arm" | "update";

/** What {@link AnafiClient.stageDsl} stages: the document and the Safe write it is for. */
export type StageDslParams = {
  safe: Hex;
  /** The Safe's owner: the key that authorizes the commit, and that sends it when the backend does not pay. */
  eoa: Hex;
  adapter: Hex;
  yaml: string;
  /** The 32-byte salt included in the document commitment. */
  salt: Hex;
  /**
   * The registry identity this document was built on, or `null` when no
   * document was committed. The engine rejects a stale identity.
   */
  parent: OnChainDsl | null;
  write: DslWrite;
  /**
   * Called once, right after an `arm` provisions the Safe, with the block the
   * provision confirmed (`null` where its receipt did not arrive), whether or
   * not the stage then succeeds. A thrown callback does not stop the stage.
   */
  onProvisioned?: (confirmedBlock: bigint | null) => void;
};

/**
 * A document the engine has staged for a Safe, with everything its commit
 * needs and the engine's sanity findings about it. The Safe owner has signed
 * nothing. A staged document commits only through
 * {@link AnafiClient.commitStagedDsl}.
 */
export interface StagedSafeDsl {
  safe: Hex;
  /** The owner ({@link StageDslParams.eoa}) that the stage checked, and that authorizes the commit. */
  eoa: Hex;
  adapter: Hex;
  yaml: string;
  /** The 32-byte salt included in the commitment. */
  salt: Hex;
  /** `keccak256(salt ‖ yaml)`, as the engine echoed it and this client re-derived it. */
  commitment: Hex;
  /** The engine's recoverable signature over the adapter-bound commit attestation. */
  engineSig: Hex;
  /** The deadline until which the engine's attestation can be committed, in
   * Unix seconds (the stage reply's `attestationValidUntil`). */
  attestationValidUntilUnixSeconds: number;
  /** Whether the commit enables the adapter in the same Safe transaction. */
  enableAdapter: boolean;
  /** The engine's sanity findings, in its order, each with its check; empty for a clean document. */
  warnings: DslStageWarning[];
  /** The block of the provision the stage made, or `null` when it made none or
   * its receipt did not arrive: the lowest block the commit reads the Safe at. */
  minReadBlock: bigint | null;
}

/** The outcome of one owner-authorized Safe execution, relayed or sent from the owner's EOA. */
export interface SafeOwnerExecResult {
  txHash: Hex;
  /**
   * `true` when the Safe's inner call succeeded, and `false` when the
   * transaction's receipt holds the Safe's `ExecutionFailure`. An owner-sent
   * write reads this from its own successful receipt. A relayed write whose
   * outcome the chain does not prove rejects instead (see {@link AnafiClient}).
   */
  success: boolean;
  /** The block of the transaction's receipt or, when a relayed transaction's
   * receipt did not arrive, the block of the Safe's `ExecutionSuccess` log
   * over the signed SafeTx. */
  confirmedBlock: bigint | null;
}

/** A wallet's registry identity together with the block it was read at, so the two describe one chain state. */
export interface OnChainDslAtBlock {
  dsl: OnChainDsl | null;
  block: bigint;
}

/**
 * Public SDK operations for adapter-bound accounts. An owner operation — a
 * Safe deploy, or one owner-authorized Safe transaction — is relayed when the
 * backend pays for it (fees are off, or the account has a sponsor: see
 * {@link AnafiClient.fetchWalletSponsorship}), and the owner's EOA sends it
 * otherwise. A relayed Safe write resolves only when this client's own reads
 * of the chain show the Safe's `ExecutionSuccess` over the signed SafeTx, and
 * rejects otherwise. A relayed deploy passes through
 * {@link waitForRelayedTransaction}. An owner-sent write resolves on its own
 * receipt. An owner operation of the ERC20Allow leg is never relayed: the
 * account sends each one as a plain transaction, and no such method reads the
 * sponsorship.
 *
 * A read that takes {@link BlockReadOptions} reads at its block under the
 * retry rule of {@link readAtBlock}; without them it reads as it always did.
 */
export interface AnafiClient {
  readEngineEncKey(): Promise<Uint8Array>;
  /**
   * Predicts the owner's deterministic Safe address from the configured
   * deployments and live factory creation code. Rejects an invalid owner
   * address or empty creation code.
   */
  predictSafe(eoa: Hex): Promise<Hex>;
  /** The block a read pinned after `floor` uses, the tip read stopping at `bounds`: see {@link resolveReadBlock}. */
  resolveReadBlock(floor: bigint | null, bounds?: Pick<BlockReadOptions, "deadline" | "signal">): Promise<bigint>;
  isWalletDeployed(aa: Hex, options?: BlockReadOptions): Promise<boolean>;
  readLiveDelegationAdapters(options?: BlockReadOptions): Promise<DelegationAdapters>;
  readAccountAdapter(aa: Hex, options?: BlockReadOptions): Promise<Hex | null>;
  /** Classifies `account` for the ERC20Allow leg, every read at one block: `options`' block, or the uncached tip. */
  classifyErc20AllowAccount(account: Hex, options?: BlockReadOptions): Promise<Erc20AllowAccountClass>;
  /** Reads the block switch of `account`, and the allowance and the cap of each of `tokens`, all at one block: `options`' block, or the uncached tip. */
  readErc20AllowDelegation(params: {
    account: Hex;
    adapter: Hex;
    tokens: readonly Hex[];
    options?: BlockReadOptions;
  }): Promise<Erc20AllowDelegation>;
  /**
   * Reads whether this chain's configured `erc20_allow` adapter runs swaps,
   * from its `swapExecutor()` at the latest block (see
   * `readErc20AllowSwapSupport`). A chain with no such row answers
   * `not_served` and reads nothing. A failed read that is not a revert
   * throws {@link Erc20AllowSwapSupportUnreadError}.
   */
  readErc20AllowSwapSupport(): Promise<Erc20AllowSwapSupport>;
  readDslCommitment(aa: Hex): Promise<OnChainDsl | null>;
  /** Reads `commitments(aa)` as it stood at `at`'s block, once at a bare block:
   * `null` when the account had committed nothing by then. */
  readDslCommitmentAtBlock(aa: Hex, at: bigint | BlockReadOptions): Promise<OnChainDsl | null>;
  /**
   * The last block the engine's fold has processed, as the backend's
   * `GET /health/deep` relays it (`engine.synced_block_height`). `null` on
   * every answer that carries no such height — the backend or the engine hop
   * unreachable, a degraded `503`, an engine predating the gauge or before its
   * first fold turn, a malformed body — so a caller never reads an unknown
   * position as a known one.
   */
  readEngineSyncedHeight(): Promise<bigint | null>;
  /**
   * Requests an owner sign-in signature and recovers encrypted wallet state.
   * Verifies the engine signature and recovered state before return.
   */
  recover(params: { aa: Hex; eoa: Hex }): Promise<RecoveredUserState>;
  /**
   * Skips one payment of the wallet: the engine withdraws the task of
   * `redemptionId`, and the rule stays on. One prompt: a SIWE sign-in by
   * `eoa` whose resource is {@link redemptionSkipSiweResourceUri} of `aa`
   * and `redemptionId`. The request goes sealed to the engine through
   * `POST /api/wallets/:aa/redemptions/:redemptionId/skip`, and the opened
   * reply is the task status and its withdrawal cause.
   *
   * A wallet that refuses to sign throws its own error, before any request.
   * A 404 or 409 refusal throws {@link RedemptionSkipRefusedError}. No
   * answer, a 5xx other than 503, or a reply that does not read, decode or
   * open throws {@link RedemptionSkipOutcomeUnknownError}: the engine can
   * have applied the skip. Each other failure, such as a 422 for a refused
   * sign-in or a 503, throws {@link BackendRequestError}.
   */
  skipRedemption(params: { aa: Hex; eoa: Hex; redemptionId: Hex }): Promise<RedemptionSkipResult>;
  /** Requests a one-time code for the canonical form of `email`. */
  requestNotificationEmailCode(params: {
    aa: Hex;
    adapter: Hex;
    email: string;
    eoa: Hex;
  }): Promise<NotificationEmailCodeRequestReply>;
  /** Proves possession of the code token and emailed six-digit code. */
  verifyNotificationEmailCode(params: {
    aa: Hex;
    codeToken: string;
    code: string;
  }): Promise<NotificationEmailCodeVerifyReply>;
  /**
   * No prompt: asks the backend to check one pay-page payment on chain and mail 1
   * receipt for it. Sends 1 request and does not retry; a reply it cannot read rejects.
   */
  sendPayReceiptEmail(params: PayReceiptEmailParams): Promise<PayReceiptEmailOutcome>;
  /**
   * Deploys the owner's predicted 1-of-1 Safe, or returns its existing
   * deployment. Refuses a `safe` that is not `predictSafe(eoa)`. When the
   * backend pays, `POST /api/wallets/provision` deploys it, and a reply that
   * names another account is refused. Otherwise `eoa` sends the factory call.
   */
  provisionPredictedSafe(params: { safe: Hex; eoa: Hex }): Promise<ProvisionWalletResult>;
  getActivity(aa: Hex): Promise<ActivityItem[]>;
  /** `GET /api/fees`: this network's live fee terms, read rather than cast. */
  fetchFeeTerms(): Promise<FeeTerms>;
  /** `GET /api/wallets/:aa/sponsorship`: whether fees are on, and whether `aa` has a sponsor. */
  fetchWalletSponsorship(aa: Hex): Promise<WalletSponsorship>;
  /** `GET /api/testing/enabled`: whether the backend serves the testing routes, `false` on its `404`. */
  testingRoutesEnabled(): Promise<boolean>;
  /**
   * `POST /api/testing/wallets/:aa/sponsorship`, testing routes only: gives
   * `aa` Anafi's own sponsor, or removes its sponsor, and answers the
   * sponsorship the backend then reads.
   */
  setTestingSponsorship(aa: Hex, sponsored: boolean): Promise<WalletSponsorship>;
  discoverAccounts(eoa: Hex): Promise<DiscoverAccountsResponse>;
  readSafeModuleEnabled(safe: Hex, adapter: Hex, options?: BlockReadOptions): Promise<boolean>;
  /**
   * Has the owner `eoa` authorize the bare `enableModule` for an admitted Safe
   * with threshold 1. Requires the configured adapter to be live.
   */
  enableSafeModule(params: { safe: Hex; eoa: Hex; adapter: Hex }): Promise<SafeOwnerExecResult>;
  /**
   * Has the owner `eoa` authorize `disableModule` for an admitted Safe with
   * threshold 1. A relayed revoke requires the adapter to be live; an
   * owner-sent revoke does not. A failed sponsorship read selects the
   * owner-sent revoke, and refuses only when `eoa` holds no gas.
   */
  disableSafeModule(params: { safe: Hex; eoa: Hex; adapter: Hex }): Promise<SafeOwnerExecResult>;
  /**
   * Has the owner authorize `legs` — one call, or a `MultiSend` batch of
   * several — as one Safe transaction, and lands it, relayed or owner-sent as
   * every owner operation is. Runs `onSigned` once the wallet answers its
   * prompt. Resolves with the Safe's verdict, and rejects on a reverted receipt.
   * With `minReadBlock`, the block of an earlier write on the Safe, such as
   * the provision that just made it, the owner checks and the nonce read at
   * or above that block.
   * With `ownerSent: true`, the owner's EOA sends the transaction and pays
   * its gas, and the client reads no sponsorship and asks no relay. A call
   * that the backend does not relay, such as one to an adapter, needs it.
   */
  executeSafeOwnerCalls(params: {
    safe: Hex;
    eoa: Hex;
    legs: readonly SafeBatchLeg[];
    onSigned?: () => void;
    minReadBlock?: bigint | null;
    ownerSent?: boolean;
  }): Promise<SafeOwnerExecResult>;
  /**
   * Stages `yaml` for `write` and opens the engine's sanity findings. An
   * `arm` provisions a predicted Safe with no code first. That raises no
   * prompt when the backend pays, and the owner's deploy transaction when it
   * does not. Nothing else in the stage prompts the wallet. After a provision
   * the Safe checks read at or above its block.
   * The method refuses an invalid Safe or adapter before it sends the stage
   * request. A stale parent throws {@link DslStaleParentError}. Another engine
   * refusal throws {@link DslStageRefusedError}.
   */
  stageDsl(params: StageDslParams): Promise<StagedSafeDsl>;
  /**
   * Has the Safe's owner authorize one Safe transaction that commits
   * `staged`, relayed or owner-sent. The transaction also enables the module
   * when `staged.enableAdapter` is true. It reads the Safe's nonce after the
   * stage, at or above `staged.minReadBlock`. It reports the wallet prompt
   * through `onStep` and the wallet's answer through `onSigned`, before the
   * relay request or the receipt wait. A thrown callback does not stop the
   * write. It refuses a staged document whose attestation has lapsed.
   */
  commitStagedDsl(params: {
    staged: StagedSafeDsl;
    onStep?: (step: "safe") => void;
    onSigned?: () => void;
  }): Promise<DslCommitSubmitResult>;
  /** {@link AnafiClient.stageDsl} for `arm`, then {@link AnafiClient.commitStagedDsl}. */
  armSafe(params: {
    safe: Hex;
    eoa: Hex;
    adapter: Hex;
    yaml: string;
    salt: Hex;
    /** The registry identity the document was built on; `null` when built on no document. */
    parent: OnChainDsl | null;
    onStep?: (step: "safe") => void;
    /** Reports that the wallet answered its prompt, before the relay request or the receipt wait.
     * A thrown callback does not stop the write. */
    onSigned?: () => void;
  }): Promise<DslCommitSubmitResult>;
  /** {@link AnafiClient.stageDsl} for `update`, then {@link AnafiClient.commitStagedDsl}. */
  commitDslFromSafe(params: {
    safe: Hex;
    eoa: Hex;
    adapter: Hex;
    yaml: string;
    salt: Hex;
    /** The registry identity the document was built on; `null` when built on no document. */
    parent: OnChainDsl | null;
    onStep?: (step: "safe") => void;
    /** Reports that the wallet answered its prompt, before the relay request or the receipt wait.
     * A thrown callback does not stop the write. */
    onSigned?: () => void;
  }): Promise<DslCommitSubmitResult>;
  /**
   * Stages `yaml` for the ERC20Allow account `account` and opens the engine's
   * sanity findings. Nothing prompts the wallet. The tokens of the document,
   * tokens(D), are each send token, the sold token of each swap and the fee
   * token. A purchase alone needs no approval of the bought token; the token
   * needs one when it is also a spent token or the fee token. Before the
   * stage request it refuses an adapter that is not this chain's
   * `erc20_allow` row, then each token cause of
   * `findErc20AllowDocumentRefusal`, in its order: a send or a swap whose
   * spent token it cannot read ({@link Erc20AllowSpentTokenUnnamedError}), a
   * swap that sells or buys `native` ({@link Erc20AllowNativeSwapTokenError}),
   * a swap that buys a token with no row in `erc20s` and a send of `native`.
   * It also refuses a document with no `global.fees_method` and a token of
   * tokens(D) with no row in `erc20s`. A document with a swap then reads the
   * adapter's `swapExecutor()`: the zero address or a revert refuses it
   * ({@link Erc20AllowSwapsNotServedError}), and each other failed read stops
   * it ({@link Erc20AllowSwapSupportUnreadError}). Then, at one tip block, it
   * refuses an adapter that the registry does not list, an account that the
   * leg does not serve, a blocked owner and a full cap on a token of
   * tokens(D) ({@link Erc20AllowNotLiveError}). With `plannedCap`, the cap of
   * its token counts as that cap after its `setCaps`. A token with allowance
   * 0 goes to `approvals`. It reads `params` one time, when it is called: a
   * later change to the caller's object changes no check and no request.
   */
  stageErc20AllowDsl(params: StageErc20AllowDslParams): Promise<StagedErc20AllowDsl>;
  /**
   * Commits `staged` from its account with plain transactions: it reads the
   * allowance of each token of `staged.tokens` again, all at one tip block,
   * sends `approve(adapter, max)` for each token with allowance 0 in that
   * order, then the `commitDsl`. A token can need an approval that
   * `staged.approvals` does not list, when the owner revoked it after the
   * stage. Each transaction waits for its receipt before the next prompt.
   * `onStep` runs before each prompt, `onSigned` after the wallet sends the
   * commit and before its receipt wait, and `onConfirmed` with the block of
   * each successful receipt, an approval that lands before a later failure
   * included; a thrown callback does not stop the write. It refuses a staged
   * document whose attestation has lapsed, before the first prompt and again
   * before the commit prompt, and rejects on a reverted receipt. Before the
   * first read and the first prompt it refuses a staged value whose
   * `commitment` is not `dslCommitment(salt, yaml)` of its own text, or whose
   * `tokens` are not tokens(D) of that text in order
   * ({@link Erc20AllowStagedDocumentMismatchError}), and it applies to
   * `staged.yaml` the same refusals as `stageErc20AllowDsl`, with the same
   * errors: each token cause of `findErc20AllowDocumentRefusal`, a missing fee
   * token, and for a document with a swap a fresh read of the adapter's
   * `swapExecutor()` ({@link Erc20AllowSwapsNotServedError},
   * {@link Erc20AllowSwapSupportUnreadError}). It reads `staged` one time,
   * when it is called: a later change to the caller's object, also from a
   * callback, changes no check and no request.
   */
  commitStagedErc20AllowDsl(params: {
    staged: StagedErc20AllowDsl;
    onStep?: (step: Erc20AllowCommitStep) => void;
    onSigned?: () => void;
    onConfirmed?: (confirmedBlock: bigint) => void;
  }): Promise<DslCommitSubmitResult>;
  /**
   * Sends `setBlocked(blocked)` from `account` to the adapter: one transaction
   * for all tokens, the allowances untouched. `onConfirmed` gets the block of
   * its successful receipt.
   */
  setErc20AllowBlocked(params: {
    account: Hex;
    adapter: Hex;
    blocked: boolean;
    onConfirmed?: (confirmedBlock: bigint) => void;
  }): Promise<Erc20AllowOwnerTransactionsResult>;
  /**
   * Sends one `setCaps(entries)` from `account` to the adapter. Refuses an
   * empty list and a window under {@link ERC20_ALLOW_MIN_CAP_PERIOD_SECONDS}.
   * `onConfirmed` gets the block of its successful receipt.
   */
  setErc20AllowCaps(params: {
    account: Hex;
    adapter: Hex;
    entries: readonly Erc20AllowCapEntry[];
    onConfirmed?: (confirmedBlock: bigint) => void;
  }): Promise<Erc20AllowOwnerTransactionsResult>;
  /** Sends one `clearCaps(tokens)` from `account` to the adapter. Refuses an empty list. `onConfirmed` gets the block of its successful receipt. */
  clearErc20AllowCaps(params: {
    account: Hex;
    adapter: Hex;
    tokens: readonly Hex[];
    onConfirmed?: (confirmedBlock: bigint) => void;
  }): Promise<Erc20AllowOwnerTransactionsResult>;
  /**
   * Reads the allowance of `account` to the adapter on each of `tokens` at
   * one tip block, then raises each allowance to the unlimited amount, in
   * order. A token whose allowance is already unlimited
   * ({@link isUnlimitedErc20Allowance}) gets no prompt. A token with a zero
   * allowance gets `approve(adapter, max)`. A token with a finite nonzero
   * allowance first gets `approve(adapter, 0)`, because some tokens, such as
   * USDT, refuse a change from one nonzero allowance to another, and then
   * `approve(adapter, max)`. `onStep(token)` runs before each reset prompt
   * and before each maximum prompt. `onConfirmed` gets the block of each
   * successful receipt as it arrives, also when a later transaction fails.
   * With no such token it sends nothing.
   */
  approveErc20AllowTokens(params: {
    account: Hex;
    adapter: Hex;
    tokens: readonly Hex[];
    onStep?: (token: Hex) => void;
    onConfirmed?: (confirmedBlock: bigint) => void;
  }): Promise<Erc20AllowOwnerTransactionsResult>;
  /**
   * Reads the allowance of `account` to the adapter on each token of `erc20s`
   * at one tip block, and sends `approve(adapter, 0)` to each token whose
   * allowance is above 0, in table order, with `onStep(token)` before each
   * prompt. `onConfirmed` gets the block of each successful receipt as it
   * arrives, also when a later transaction fails. It needs no backend. With
   * no such token it sends nothing.
   */
  revokeErc20Allowances(params: {
    account: Hex;
    adapter: Hex;
    onStep?: (token: Hex) => void;
    onConfirmed?: (confirmedBlock: bigint) => void;
  }): Promise<Erc20AllowOwnerTransactionsResult>;
  /**
   * Sends one ERC-20 `transfer` of `amount` base units of `token` from
   * `payer` to `payee`, and answers what became of it. It is a plain
   * transaction of the payer's own wallet: no adapter, no registry and no
   * backend is in it.
   *
   * Before the wallet is asked, it checks that `signal` is not aborted, that
   * the wallet is on this client's chain, and that its connected account is
   * `payer`; each of these answers `stopped_before_request`. It rejects for a
   * wallet client with no `getAddresses` or no `getChainId`.
   *
   * It answers {@link Erc20PaymentOutcome}. A receipt in a block below
   * `params.lowestPaymentBlock` is never `paid`: it answers
   * `receipt_below_lowest_block`. The receipt must name the mined
   * transaction; one that names none rejects. A rejection by the payer
   * rejects with the wallet's own error, and a wallet client that throws
   * `OwnerRequestCancelledError` answers `stopped_before_request`. A wallet
   * answer that is not a 32-byte hex hash rejects before `onSubmitted`, and
   * the transfer can have been sent all the same. A receipt that does not
   * arrive in time rejects too; the caller then holds the submitted hash
   * from `onSubmitted`.
   */
  sendErc20Payment(params: SendErc20PaymentParams): Promise<Erc20PaymentOutcome>;
  /**
   * Sets up the monthly payment of `params.plan` from the payer's own wallet,
   * one plain transaction at a time, and answers what became of it. It sends
   * the payment at most once, and only when `paymentConfirmed` is false.
   *
   * Before each wallet request it reads the payer's allowance and cap of the
   * plan's token, its block switch, its committed document and its account
   * class, all at one block: the tip, or the block of the last receipt when
   * the tip is below it. From these facts it builds the remaining calls again
   * ({@link buildErc20AllowSubscriptionCalls}) and asks for the first one. So
   * a step that the chain state already satisfies is skipped, and a step is
   * complete by the chain state that it makes. The payment is complete when
   * its receipt holds the token's `Transfer(payer, payee, amount)` event, in a
   * block at or above `params.lowestPaymentBlock`.
   *
   * Before each request it also checks that `signal` is not aborted, that the
   * wallet is on this client's chain and that its connected account is
   * `payer`. After these checks, as the last check before the commit request,
   * it counts the staged attestation as lapsed when no more than
   * {@link ERC20_ALLOW_SUBSCRIPTION_ATTESTATION_MARGIN_SECONDS} remain to its
   * deadline. A step whose transaction succeeds and whose state a later read
   * does not show ends the setup; the setup never asks for a step twice.
   *
   * Before any read it refuses an adapter that is not this chain's
   * `erc20_allow` row, a staged document of another account than `payer`, a
   * staged document that pulls a token other than the plan's token, a cap on
   * another token and a cap window under
   * {@link ERC20_ALLOW_MIN_CAP_PERIOD_SECONDS}. Then, before any other read
   * and any request, it refuses a staged value whose commitment or tokens are
   * not the ones of its own text, as `commitStagedErc20AllowDsl` does, and it
   * applies to `plan.staged.yaml` the same refusals as `stageErc20AllowDsl`,
   * with the same errors: each token cause of
   * `findErc20AllowDocumentRefusal`, a missing fee token, and for a document
   * with a swap a fresh read of the adapter's `swapExecutor()`
   * ({@link Erc20AllowSwapsNotServedError}, {@link Erc20AllowSwapSupportUnreadError}).
   * It also refuses a wallet client with no `getAddresses` or no
   * `getChainId`. At each read it refuses an adapter that the registry does
   * not list, an account that the leg does not serve and a blocked owner
   * ({@link Erc20AllowNotLiveError}). A rejection by the payer rejects with
   * the wallet's own error, a wallet answer that is not a 32-byte hex hash
   * rejects before `onSubmitted`, and a receipt that does not arrive in time
   * rejects too. It reads the values of `params` one time, when it is
   * called: a later change to the caller's plan, also from a callback,
   * changes no check and no request.
   */
  setUpErc20AllowSubscription(params: SetUpErc20AllowSubscriptionParams): Promise<Erc20AllowSubscriptionOutcome>;
  /**
   * Sets up the monthly payment of `params.plan` with one atomic EIP-5792
   * batch of the remaining calls, and answers what became of it.
   *
   * It reads the facts of the payer as `setUpErc20AllowSubscription` does,
   * builds the same call list ({@link buildErc20AllowSubscriptionCalls}) and
   * puts it in one `sendCalls` request under a new identifier. The identifier
   * goes to `onRequested` before the request. It runs the stop checks of
   * `setUpErc20AllowSubscription` before the request and, for a batch with the
   * commit, the deadline of the attestation with the same margin as the last
   * check. After the wallet accepted the batch, it reads the calls status
   * until it is final or until a bounded wait ends (a read still open then is
   * `unknown`), classifies it
   * ({@link classifyErc20AllowSubscriptionBatchStatus}), and checks a payment
   * that the status claims against the receipt that this client's public
   * client reads, independent of the wallet: that receipt must hold the
   * transfer in a block at or above `params.lowestPaymentBlock`. With the
   * proof of the payment, or with a final batch that holds no payment, it
   * reads the chain for the other steps. After the request, a failed node
   * read never rejects: a failed read there after the proof answers
   * `setup_state_unread` with the payment, and each other one `unknown`.
   *
   * A wallet error that proves a refusal before acceptance (an unsupported
   * method or capability, an unsupported chain, atomicity not supported, a
   * rejected account upgrade, invalid parameters, an unauthorized request)
   * answers `batch_refused`. A wallet client with no `sendCalls` or no
   * `getCallsStatus` answers it too. Any other wallet error can hide an
   * accepted batch, so the setup reads the status of its identifier. A
   * rejection by the payer rejects with the wallet's own error. It reads
   * `params` and refuses a plan, its staged text, a wallet client and an
   * account as `setUpErc20AllowSubscription` does.
   */
  setUpErc20AllowSubscriptionInBatch(
    params: SetUpErc20AllowSubscriptionInBatchParams,
  ): Promise<Erc20AllowSubscriptionBatchOutcome>;
  /**
   * Reads the calls status of the earlier batch `params.batchId` one time,
   * with no prompt, and answers its result as
   * `setUpErc20AllowSubscriptionInBatch` classifies it, with the same
   * answers to a failed node read. A status that the wallet client cannot
   * read, or a wallet client with no `getCallsStatus`, answers `unknown`; a
   * wallet that does not know the identifier (EIP-5792 code 5730) answers
   * `unknown_to_wallet`. It applies the plan checks of
   * `setUpErc20AllowSubscription`, and not its check of the staged text,
   * because it sends nothing.
   */
  readErc20AllowSubscriptionBatchResult(
    params: ReadErc20AllowSubscriptionBatchResultParams,
  ): Promise<Erc20AllowSubscriptionBatchResult>;
  /**
   * Whether the connected wallet supports an atomic batch for `account` on
   * this client's chain: its `atomic` capability is `supported` or `ready`.
   * A wallet client with no `getCapabilities`, a failed read and each other
   * answer mean no batch. It never rejects.
   */
  readWalletAtomicBatchSupport(account: Hex): Promise<boolean>;
  /**
   * Reads what the chain shows now of the stored payment transaction
   * `params.txHash`, with no wallet request. `paid` needs the token's
   * `Transfer(payer, payee, amount)` event in a successful receipt
   * ({@link logsHoldErc20Transfer}) at or above `params.lowestPaymentBlock`;
   * a receipt below it answers `receipt_below_lowest_block`. With no receipt
   * it asks the node for the transaction: `pending` when the node knows it,
   * `not_found` when it does not. The result has no block time. A failed
   * read, a receipt that names no mined transaction, and a public client
   * with no `getTransactionReceipt` or no `getTransaction` reject.
   */
  readErc20PaymentTransactionState(
    params: ReadErc20PaymentTransactionStateParams,
  ): Promise<Erc20PaymentTransactionState>;
  /**
   * Scans the token's `Transfer(payer, payee, amount)` events from
   * `params.fromBlock` to the uncached tip, at most
   * {@link ERC20_PAYMENT_TRANSFER_SCAN_MAX_BLOCKS} blocks in one log read, with
   * no wallet request. The amount must be exact, and a removed log does not
   * count. A log with a malformed field, a failed read and a public client
   * with no `getLogs` reject. A start above the tip reads no logs.
   */
  scanErc20PaymentTransfers(params: ScanErc20PaymentTransfersParams): Promise<Erc20PaymentTransferScan>;
}

/** The validated success reply from the stage route. */
type StagedDslReply = {
  adapter: Hex;
  commitment: Hex;
  engineSig: Hex;
  dslVersion: number;
  attestationValidUntil: number;
  sealedWarnings?: SealedResponse;
};

/**
 * The text that the ERC20Allow decision of the client reads: the text and the
 * adapter of a stage request, or a staged value, whose commitment and tokens
 * must be the ones of its own text.
 */
type Erc20AllowDecisionDocument =
  | { kind: "stage_request"; yaml: string; adapter: Hex }
  | { kind: "staged"; staged: StagedErc20AllowDsl };

const REASONABLE_ATTESTATION_WINDOW_SECS = 3600;
const REQUEST_TIMEOUT_MS = 180_000;
/** How long a `GET /health/deep` may take: the backend caps its own engine probe well inside this. */
const ENGINE_HEALTH_TIMEOUT_MS = 10_000;
/**
 * How long an email-code sign-in's `Expiration Time` lies after its `Issued At`: the engine's
 * replay guard accepts a sign-in for the request lifetime of the Rust implementation (300 s) after
 * `Issued At`, so a later expiry would promise a window the engine refuses anyway.
 */
const SIWE_REQUEST_TTL_MS = 300_000;
const SAFE_MODULE_PAGE_SIZE = 50n;
const SAFE_MODULE_PAGE_LIMIT = 20;
/** How long a relayed write waits for this client's RPC to return its receipt; see {@link waitForRelayedTransaction}. */
const RELAYED_TRANSACTION_RECEIPT_TIMEOUT_MS = 60_000;
/**
 * The most blocks that the log scan of a relayed Safe write with no receipt reads, in one `eth_getLogs` call,
 * from the tip read before the relay request.
 */
const RELAYED_SAFE_EXEC_LOG_SCAN_MAX_BLOCKS = 2_000n;
/** How long an owner-sent transaction may take to return its receipt: the bound that a relayed request gets, {@link REQUEST_TIMEOUT_MS}. */
const OWNER_TRANSACTION_RECEIPT_TIMEOUT_MS = REQUEST_TIMEOUT_MS;
/** How long a subscription batch may stay pending after the wallet accepted it: the bound of an owner-sent receipt. */
const BATCH_STATUS_WAIT_MS = OWNER_TRANSACTION_RECEIPT_TIMEOUT_MS;
/** The wait between 2 reads of the calls status of a pending batch. */
const BATCH_STATUS_POLL_INTERVAL_MS = 2_000;
/** How long one read of the calls status of an earlier batch may take before its result is `unknown`. */
const BATCH_STATUS_READ_TIMEOUT_MS = 20_000;
/** The EIP-1193 code of a request that the user rejected. */
const USER_REJECTED_REQUEST_CODE = 4001;
/**
 * The wallet error codes that prove a refusal of a batch before the wallet
 * accepted it: EIP-1193 unauthorized (4100) and unsupported method (4200),
 * JSON-RPC method not found (-32601) and invalid parameters (-32602), and
 * EIP-5792 unsupported capability (5700), unsupported chain (5710), batch too
 * large (5740), rejected upgrade (5750) and atomicity not supported (5760).
 * The duplicate identifier (5720) is not here: it says that a batch with this
 * identifier exists.
 */
const BATCH_REFUSAL_CODES: ReadonlySet<number> = new Set([4100, 4200, -32601, -32602, 5700, 5710, 5740, 5750, 5760]);
/** The EIP-5792 wallet error code of a calls status read for a batch identifier that the wallet does not know. */
const UNKNOWN_BATCH_ID_CODE = 5730;
/** How deep {@link readWalletErrorCode} and {@link hasErrorNamed} follow an error's `cause` chain. */
const MAX_ERROR_CAUSE_DEPTH = 16;
/**
 * How long the SDK's own reads pinned after its own write may take, retries
 * included (see {@link readAtBlock}): the deploy check after an owner-sent
 * deploy, the Safe checks after a provision, the nonce read after one, and
 * each read of the subscription setup.
 */
const READ_AFTER_WRITE_DEADLINE_MS = 20_000;
/** The way out a revoke names when this client cannot send it: the owner disables the module through another wallet and pays its gas. */
const SELF_FUNDED_REVOKE_HINT =
  "Use the self-funded path instead: disable the module from the Safe itself, for example in its own wallet UI.";
/**
 * The topic of Safe's `ExecutionFailure(bytes32,uint256)`. A Safe emits it
 * when its inner call fails under a nonzero `safeTxGas` or `gasPrice`. The
 * backend's relay and the admin command-line tool read the same event.
 */
const SAFE_EXECUTION_FAILURE_TOPIC = toEventSelector("ExecutionFailure(bytes32,uint256)");
/**
 * The topic of Safe's `ExecutionSuccess(bytes32,uint256)`: a Safe emits it from
 * `execTransaction` once its inner call succeeded, over the SafeTx hash that
 * {@link readSafeExecutionLogTxHash} reads.
 */
const SAFE_EXECUTION_SUCCESS_TOPIC = toEventSelector("ExecutionSuccess(bytes32,uint256)");

/** The receipt fields that decide a transaction's outcome: its status, its logs, and the block it landed in. */
interface TransactionOutcomeReceipt {
  status: "success" | "reverted";
  logs: TransactionLog[];
  blockNumber: bigint;
}

/** Reads the block number of a receipt record, and throws on a missing or malformed one. */
function readReceiptBlockNumber(receipt: Record<string, unknown>, label: string): bigint {
  if (typeof receipt.blockNumber !== "bigint" || receipt.blockNumber < 0n)
    throw new Error(`${label}: invalid blockNumber`);
  return receipt.blockNumber;
}

/**
 * Reads the receipt that `publicClient` returned for `txHash`, rather than
 * casting it. A log with no valid address, topics or hex `data` is refused.
 */
function readTransactionOutcomeReceipt(value: unknown, txHash: Hex): TransactionOutcomeReceipt {
  const label = `receipt of ${txHash}`;
  const receipt = responseRecord(value, label);
  if (receipt.status !== "success" && receipt.status !== "reverted") throw new Error(`${label}: invalid status`);
  if (!Array.isArray(receipt.logs)) throw new Error(`${label}: invalid logs`);
  const logs = receipt.logs.map((entry, index) => {
    const log = responseRecord(entry, `${label} log ${index}`);
    if (typeof log.address !== "string" || !isAddress(log.address, { strict: false }))
      throw new Error(`${label} log ${index}: invalid address`);
    if (!Array.isArray(log.topics) || !log.topics.every((topic) => typeof topic === "string" && isHex(topic)))
      throw new Error(`${label} log ${index}: invalid topics`);
    if (typeof log.data !== "string" || !isHex(log.data)) throw new Error(`${label} log ${index}: invalid data`);
    return { address: log.address as Hex, topics: log.topics as Hex[], data: log.data };
  });
  return { status: receipt.status, logs, blockNumber: readReceiptBlockNumber(receipt, label) };
}

/** The SafeTx hash that a Safe execution log names: `topics[1]` from Safe 1.4.1 on, the first 32-byte word of `data` on Safe 1.3.0, `null` when the log holds neither. */
function readSafeExecutionLogTxHash(log: TransactionLog): Hex | null {
  if (log.topics.length >= 2) return log.topics[1];
  return size(log.data) >= 32 ? slice(log.data, 0, 32) : null;
}

/** Whether `logs` of a mined transaction hold `safe`'s `ExecutionSuccess` over the SafeTx `safeTxHash`. */
function logsHoldSafeExecutionSuccess(logs: readonly TransactionLog[], safe: Hex, safeTxHash: Hex): boolean {
  const wanted = safeTxHash.toLowerCase();
  return logs.some(
    (log) =>
      sameAddress(log.address, safe) &&
      log.topics[0] === SAFE_EXECUTION_SUCCESS_TOPIC &&
      readSafeExecutionLogTxHash(log)?.toLowerCase() === wanted,
  );
}

/** The receipt of a payment: what an outcome receipt holds, plus the hash of the transaction that was mined. */
interface Erc20PaymentReceipt {
  status: "success" | "reverted";
  logs: TransactionLog[];
  blockNumber: bigint;
  transactionHash: Hex;
}

/**
 * Reads the receipt of a payment that the wallet submitted as
 * `submittedTxHash`. On top of {@link readTransactionOutcomeReceipt} it reads
 * the hash of the mined transaction, which differs from `submittedTxHash`
 * after a replacement. A missing or malformed `transactionHash` is refused,
 * because the outcome names the mined transaction.
 */
function readErc20PaymentReceipt(value: unknown, submittedTxHash: Hex): Erc20PaymentReceipt {
  const outcomeReceipt = readTransactionOutcomeReceipt(value, submittedTxHash);
  const label = `receipt of ${submittedTxHash}`;
  const transactionHash = responseRecord(value, label).transactionHash;
  if (typeof transactionHash !== "string") throw new Error(`${label}: invalid transactionHash`);
  assertBytes32Hex(transactionHash as Hex, `${label} transactionHash`);
  return { ...outcomeReceipt, transactionHash: transactionHash as Hex };
}

/** How a wallet replaced a pending owner transaction, in viem's words. */
type OwnerTransactionReplacementReason = "cancelled" | "replaced" | "repriced";

/** Reads the reason of a replacement that `waitForTransactionReceipt` reported. An unreadable reason reads as `replaced`. */
function readOwnerTransactionReplacementReason(replacement: unknown): OwnerTransactionReplacementReason {
  const reason =
    typeof replacement === "object" && replacement !== null ? (replacement as { reason?: unknown }).reason : undefined;
  return reason === "cancelled" || reason === "repriced" ? reason : "replaced";
}

/**
 * One owner transaction after it was mined: the hash that the wallet
 * returned, the receipt that the chain answered, not yet read, and how the
 * wallet replaced the submitted transaction, `null` when it did not.
 */
interface MinedOwnerTransaction {
  submittedTxHash: Hex;
  rawReceipt: unknown;
  replacementReason: OwnerTransactionReplacementReason | null;
}

/**
 * Answers what the receipt `rawReceipt` of the transaction submitted as
 * `submittedTxHash` says of the payment `transfer`
 * ({@link readErc20PaymentReceipt}): `receipt_below_lowest_block` for a
 * receipt in a block below `lowestPaymentBlock`, whatever it holds; else
 * `paid` when a successful receipt holds the `Transfer` event of `transfer`,
 * `reverted` for a failed receipt and `mined_without_transfer` for a
 * successful one.
 */
function readErc20PaymentReceiptVerdict(
  rawReceipt: unknown,
  submittedTxHash: Hex,
  transfer: Erc20PaymentTransfer,
  lowestPaymentBlock: bigint,
): Extract<
  Erc20PaymentOutcome,
  { kind: "paid" | "reverted" | "mined_without_transfer" | "receipt_below_lowest_block" }
> {
  const receipt = readErc20PaymentReceipt(rawReceipt, submittedTxHash);
  const txHash = receipt.transactionHash;
  // A wallet can answer the hash of an older transaction, and the node then answers its real old receipt.
  if (receipt.blockNumber < lowestPaymentBlock)
    return { kind: "receipt_below_lowest_block", txHash, blockNumber: receipt.blockNumber };
  if (receipt.status === "success" && logsHoldErc20Transfer(receipt.logs, transfer))
    return { kind: "paid", txHash, blockNumber: receipt.blockNumber };
  return receipt.status === "success" ? { kind: "mined_without_transfer", txHash } : { kind: "reverted", txHash };
}

/**
 * Answers what became of the payment `transfer` from the receipt of `mined`
 * ({@link readErc20PaymentReceiptVerdict}) with `lowestPaymentBlock`. `paid`
 * and `receipt_below_lowest_block` stand also after a cancel that the wallet
 * reported; each other verdict after a cancel replacement is
 * `cancelled_in_wallet`.
 */
function readErc20PaymentOutcome(
  mined: MinedOwnerTransaction,
  transfer: Erc20PaymentTransfer,
  lowestPaymentBlock: bigint,
): Exclude<Erc20PaymentOutcome, { kind: "stopped_before_request" }> {
  const verdict = readErc20PaymentReceiptVerdict(mined.rawReceipt, mined.submittedTxHash, transfer, lowestPaymentBlock);
  if (
    verdict.kind !== "paid" &&
    verdict.kind !== "receipt_below_lowest_block" &&
    mined.replacementReason === "cancelled"
  )
    return { kind: "cancelled_in_wallet", txHash: verdict.txHash };
  return verdict;
}

/** One log that a scan read: the log, where it is, and whether the node removed it in a reorganization. */
interface ScannedLog extends Erc20PaymentTransferLocation {
  log: TransactionLog;
  removed: boolean;
}

/** Reads one log of a scan in viem's form, `label` in its errors, and throws on a missing or malformed field. */
function readScannedLog(value: unknown, label: string): ScannedLog {
  const entry = responseRecord(value, label);
  const { address, topics, data, transactionHash, blockNumber, logIndex, removed } = entry;
  if (typeof address !== "string" || !isAddress(address, { strict: false }))
    throw new Error(`${label}: invalid address`);
  if (!Array.isArray(topics) || !topics.every((topic) => typeof topic === "string" && isHex(topic)))
    throw new Error(`${label}: invalid topics`);
  if (typeof data !== "string" || !isHex(data)) throw new Error(`${label}: invalid data`);
  if (typeof transactionHash !== "string") throw new Error(`${label}: invalid transactionHash`);
  assertBytes32Hex(transactionHash as Hex, `${label} transactionHash`);
  if (typeof blockNumber !== "bigint" || blockNumber < 0n) throw new Error(`${label}: invalid blockNumber`);
  if (typeof logIndex !== "number" || !Number.isSafeInteger(logIndex) || logIndex < 0)
    throw new Error(`${label}: invalid logIndex`);
  return {
    log: { address: address as Hex, topics: topics as Hex[], data },
    txHash: transactionHash as Hex,
    blockNumber,
    logIndex,
    removed: removed === true,
  };
}

/**
 * Waits up to {@link RELAYED_TRANSACTION_RECEIPT_TIMEOUT_MS} for
 * `publicClient`'s own RPC to return the receipt of `txHash`, a transaction
 * the backend's relay reported landed, with the wait that
 * {@link waitForRelayedTransaction} describes. Resolves with the receipt as
 * the RPC answered it, not yet read, or with `null` when it did not arrive.
 * It never rejects.
 */
async function waitForRelayedTransactionReceipt(publicClient: AnafiPublicClient, txHash: Hex): Promise<unknown | null> {
  try {
    return await publicClient.waitForTransactionReceipt({
      hash: txHash,
      timeout: RELAYED_TRANSACTION_RECEIPT_TIMEOUT_MS,
      checkReplacement: false,
    });
  } catch (error) {
    console.warn(
      `this client's RPC returned no receipt for relayed transaction ${txHash}; reading on without it`,
      error,
    );
    return null;
  }
}

/**
 * Waits up to {@link RELAYED_TRANSACTION_RECEIPT_TIMEOUT_MS} for
 * `publicClient`'s own RPC to return the receipt of `txHash`, a transaction
 * the backend's relay reported landed. Resolves with the receipt's block, or
 * with `null` when the receipt did not arrive or carried no valid block.
 *
 * The relay reads the chain through another provider, which can be ahead of
 * this client's, so a read made the moment the relay answers can miss the
 * write. It never rejects.
 *
 * The wait skips viem's replacement check. The relay answers only after the
 * transaction is mined, and `txHash` is the mined transaction, so there is no
 * replacement to find. On an RPC that spreads its calls over nodes at
 * different heights, that check can find `txHash` itself in its block, fail
 * to read its receipt from a node behind it, and stop the wait at once.
 */
export async function waitForRelayedTransaction(publicClient: AnafiPublicClient, txHash: Hex): Promise<bigint | null> {
  const receipt = await waitForRelayedTransactionReceipt(publicClient, txHash);
  if (receipt === null) return null;
  const label = `receipt of relayed transaction ${txHash}`;
  try {
    return readReceiptBlockNumber(responseRecord(receipt, label), label);
  } catch (error) {
    console.warn(
      `this client's RPC returned no receipt for relayed transaction ${txHash}; reading on without it`,
      error,
    );
    return null;
  }
}

function sameAddress(left: Hex, right: Hex): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * Answers a deep copy of `value` that shares no array and no object with it:
 * each array and each object is copied, an object as a plain object of its
 * own enumerable fields, and each other value (a string, a `bigint`, a
 * number) stays as it is.
 */
function deepCopyPlainValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item: unknown) => deepCopyPlainValue(item)) as T;
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, deepCopyPlainValue(field)])) as T;
}

function readResponseHex(value: unknown, label: string): Hex {
  if (typeof value !== "string" || !isHex(value)) throw new Error(`${label}: expected 0x-prefixed hex`);
  return value;
}

function isByteArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255);
}

function readSealedResponse(value: unknown, label: string): SealedResponse {
  const body = responseRecord(value, label);
  if (!isByteArray(body.nonce) || !isByteArray(body.ct)) throw new Error(`${label}: invalid sealed response`);
  return { nonce: body.nonce, ct: body.ct };
}

/**
 * Reads a stale-parent refusal's `current_document` — the registry identity the
 * chain held when the engine refused — mapping an absent or `null` field and
 * the registry's "nothing committed" pair (version 0) to `null`.
 */
function readStaleParentCurrentDocument(value: unknown, label: string): OnChainDsl | null {
  if (value === undefined || value === null) return null;
  const document = responseRecord(value, label);
  if (!Number.isSafeInteger(document.version) || Number(document.version) < 0)
    throw new Error(`${label}: invalid version`);
  const hash = readResponseHex(document.hash, `${label}.hash`);
  assertBytes32Hex(hash, `${label}.hash`);
  return document.version === 0 ? null : { hash, version: Number(document.version) };
}

function readStagedDslReply(value: unknown): StagedDslReply {
  const body = responseRecord(value, "stageDsl");
  if (typeof body.adapter !== "string" || !isAddress(body.adapter, { strict: false })) {
    throw new Error(`stageDsl: invalid adapter ${JSON.stringify(body.adapter)}`);
  }
  const adapter = body.adapter as Hex;
  const commitment = readResponseHex(body.commitment, "stageDsl.commitment");
  assertBytes32Hex(commitment, "stageDsl.commitment");
  const engineSig = readResponseHex(body.engineSig, "stageDsl.engineSig");
  if (!Number.isSafeInteger(body.dslVersion) || Number(body.dslVersion) < 0)
    throw new Error("stageDsl: invalid dslVersion");
  if (!Number.isSafeInteger(body.attestationValidUntil) || Number(body.attestationValidUntil) < 0) {
    throw new Error("stageDsl: invalid attestationValidUntil");
  }
  return {
    adapter,
    commitment,
    engineSig,
    dslVersion: Number(body.dslVersion),
    attestationValidUntil: Number(body.attestationValidUntil),
    ...(body.sealedWarnings === undefined
      ? {}
      : { sealedWarnings: readSealedResponse(body.sealedWarnings, "stageDsl.sealedWarnings") }),
  };
}

/** Whether one entry of the engine's sealed findings has the shape of a {@link DslStageWarning}. */
function isDslStageWarning(value: unknown): value is DslStageWarning {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.check === "string" &&
    (typeof entry.rule === "string" || entry.rule === null) &&
    typeof entry.message === "string"
  );
}

/** Reads the provisioning route's reply; the block comes from this client's own receipt wait. */
function readProvisionWalletResult(value: unknown): Omit<ProvisionWalletResult, "confirmedBlock"> {
  const body = responseRecord(value, "provisionWallet");
  if (typeof body.aa !== "string" || !isAddress(body.aa, { strict: false }))
    throw new Error("provisionWallet: invalid account address");
  if (body.accountKind !== "safe_module") throw new Error("provisionWallet: invalid account kind");
  if (body.kind !== "deployed" && body.kind !== "already_deployed") throw new Error("provisionWallet: invalid outcome");
  const account = body.aa as Hex;
  const txHash = body.txHash === undefined ? undefined : readResponseHex(body.txHash, "provisionWallet.txHash");
  return { aa: account, accountKind: body.accountKind, kind: body.kind, ...(txHash === undefined ? {} : { txHash }) };
}

/** Reads the hash of the transaction that the relay reports mined for a Safe execution; the chain decides the outcome. */
function readSponsoredSafeExecTxHash(value: unknown): Hex {
  return readResponseHex(responseRecord(value, "safe.sponsor_exec").txHash, "safe.sponsor_exec.txHash");
}

/** Gives `step` to `onStep`; a thrown callback does not stop the flow, and the warning names the step, an object step as its JSON. */
function invokeStepCallbackSafely<Step>(onStep: ((step: Step) => void) | undefined, step: Step): void {
  if (!onStep) return;
  try {
    onStep(step);
  } catch (error) {
    console.warn(
      `onStep(${typeof step === "object" && step !== null ? JSON.stringify(step) : String(step)}) threw; continuing the flow`,
      error,
    );
  }
}

/** Gives `confirmedBlock`, the block of a successful receipt, to `onConfirmed`; a thrown callback does not stop the flow. */
function invokeConfirmedCallbackSafely(
  onConfirmed: ((confirmedBlock: bigint) => void) | undefined,
  confirmedBlock: bigint,
): void {
  if (!onConfirmed) return;
  try {
    onConfirmed(confirmedBlock);
  } catch (error) {
    console.warn(`onConfirmed(${confirmedBlock}) threw; continuing the flow`, error);
  }
}

function invokeSignedCallbackSafely(onSigned: (() => void) | undefined): void {
  if (!onSigned) return;
  try {
    onSigned();
  } catch (error) {
    console.warn("onSigned() threw; continuing the flow", error);
  }
}

/** Gives `submitted`, the hash or the batch identifier that the wallet returned, to `onSubmitted`; a thrown callback does not stop the flow. */
function invokeSubmittedCallbackSafely<Submitted extends string>(
  onSubmitted: ((submitted: Submitted) => void) | undefined,
  submitted: Submitted,
): void {
  if (!onSubmitted) return;
  try {
    onSubmitted(submitted);
  } catch (error) {
    console.warn(`onSubmitted(${submitted}) threw; continuing the flow`, error);
  }
}

/** The first numeric `code` on `error` or on its `cause` chain: the EIP-1193, JSON-RPC or EIP-5792 code of a wallet error; `null` when none is there. */
function readWalletErrorCode(error: unknown): number | null {
  let link: unknown = error;
  for (let depth = 0; typeof link === "object" && link !== null && depth < MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    if ("code" in link && typeof link.code === "number") return link.code;
    link = "cause" in link ? link.cause : undefined;
  }
  return null;
}

/** Whether `error` or an error on its `cause` chain has the name `name`, the way to know a viem error class without `instanceof`. */
function hasErrorNamed(error: unknown, name: string): boolean {
  let link: unknown = error;
  for (let depth = 0; typeof link === "object" && link !== null && depth < MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    if ("name" in link && link.name === name) return true;
    link = "cause" in link ? link.cause : undefined;
  }
  return false;
}

/**
 * Runs `onRequested` just before a wallet request, and waits for the promise
 * that it returns; a thrown callback or a rejected promise does not stop the
 * flow.
 */
async function invokeRequestedCallbackSafely(onRequested: (() => void | Promise<void>) | undefined): Promise<void> {
  if (!onRequested) return;
  try {
    await onRequested();
  } catch (error) {
    console.warn("onRequested() threw; continuing the flow", error);
  }
}

/** Gives `confirmed`, a step that the chain confirmed, to `onStepConfirmed`; a thrown callback does not stop the flow. */
function invokeStepConfirmedCallbackSafely(
  onStepConfirmed: ((confirmed: Erc20AllowSubscriptionConfirmedStep) => void) | undefined,
  confirmed: Erc20AllowSubscriptionConfirmedStep,
): void {
  if (!onStepConfirmed) return;
  try {
    onStepConfirmed(confirmed);
  } catch (error) {
    console.warn(`onStepConfirmed(${confirmed.step}) threw; continuing the flow`, error);
  }
}

function assertNetworkMatchesChainId(network: Network, chainId: number): void {
  if (!(NETWORKS as readonly string[]).includes(network)) {
    throw new Error(`network must be one of ${NETWORKS.join(", ")}, got ${JSON.stringify(network)}`);
  }
  const expected = NETWORK_CHAIN_IDS[network];
  if (expected !== chainId)
    throw new Error(`network ${network} is chain ${expected}, not the configured chainId ${chainId}`);
}

/** Constructs an adapter-aware Anafi client bound to one chain. */
export function createAnafiClient(cfg: AnafiClientConfig): AnafiClient {
  assertNetworkMatchesChainId(cfg.network, cfg.chainId);
  const fetchImpl = cfg.fetchImpl ?? fetch;

  /** The engine's sealed staging refusal inside a failed reply's body, opened, or `null` when the body carries none this request can open. */
  async function openDslStageRefusal(
    responseSecret: ResponseSecret,
    text: string,
    url: string,
  ): Promise<{ message: string; reason: unknown; currentDocument: unknown } | null> {
    try {
      const parsed = responseRecord(JSON.parse(text) as unknown, `POST ${url} error`);
      if (parsed.error !== "invalid_dsl" || parsed.sealed_error === undefined) return null;
      const opened = await openResponse(
        responseSecret,
        readSealedResponse(parsed.sealed_error, `POST ${url} sealed_error`),
      );
      const refusal = responseRecord(
        JSON.parse(new TextDecoder().decode(opened)) as unknown,
        `POST ${url} opened error`,
      );
      return typeof refusal.message === "string" && refusal.message.length > 0
        ? { message: refusal.message, reason: refusal.reason, currentDocument: refusal.current_document }
        : null;
    } catch {
      return null;
    }
  }

  /**
   * POSTs `body` and returns the success answer, its body unread. A request
   * that gets no answer, or a non-success answer, is a {@link BackendRequestError}
   * with the status. No answer has a `null` status. A sealed `stale_parent`
   * refusal throws {@link DslStaleParentError}. The notification-email reason
   * throws its {@link NotificationEmailNotVerifiedError} subclass. Other opened
   * refusals throw {@link DslStageRefusedError}. A non-success answer whose body
   * does not read is a {@link BackendResponseUnreadableError} with the status, an
   * empty `responseText`, and the read failure as its `cause`. The request
   * waits `timeoutMs` for the answer.
   */
  async function postJsonForOkResponse(
    path: string,
    body: unknown,
    responseSecret?: ResponseSecret,
    timeoutMs: number = REQUEST_TIMEOUT_MS,
  ): Promise<Response> {
    const url = `${cfg.backendUrl}${path}`;
    const route = `POST ${url}`;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new BackendRequestError({
        route,
        status: null,
        responseText: "",
        message: `${route} failed: ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
      });
    }
    if (!response.ok) {
      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        throw new BackendResponseUnreadableError({ route, status: response.status, cause: error });
      }
      const refusal = responseSecret ? await openDslStageRefusal(responseSecret, text, url) : null;
      if (refusal) {
        if (response.status === 409 && refusal.reason === "stale_parent") {
          throw new DslStaleParentError(
            refusal.message,
            readStaleParentCurrentDocument(refusal.currentDocument, `POST ${url} current_document`),
          );
        }
        const params = { route, status: response.status, responseText: text, refusal: refusal.message };
        throw refusal.reason === "notification_email_not_verified"
          ? new NotificationEmailNotVerifiedError(params)
          : new DslStageRefusedError(params);
      }
      throw new BackendRequestError({ route, status: response.status, responseText: text });
    }
    return response;
  }

  /**
   * POSTs `body` as {@link postJsonForOkResponse} does and returns the success
   * body parsed as JSON. A failure to parse it throws as it was raised.
   */
  async function postJson(path: string, body: unknown, responseSecret?: ResponseSecret): Promise<unknown> {
    return (await postJsonForOkResponse(path, body, responseSecret)).json();
  }

  async function readEngineEncKey(): Promise<Uint8Array> {
    const raw = (await cfg.publicClient.readContract({
      address: cfg.addresses.anafiRegistry,
      abi: ANAFI_REGISTRY_ABI,
      functionName: "engineEncKey",
    })) as Hex;
    assertBytes32Hex(raw, "engineEncKey");
    return hexToBytes(raw);
  }

  async function readEngineSigKey(): Promise<Hex> {
    return (await cfg.publicClient.readContract({
      address: cfg.addresses.anafiRegistry,
      abi: ANAFI_REGISTRY_ABI,
      functionName: "engineSigKey",
    })) as Hex;
  }

  function requireSafeAddresses(): SafeLegAddresses {
    if (!cfg.addresses.safe)
      throw new Error("this deployment configures no Safe singleton, proxy factory or MultiSend");
    return cfg.addresses.safe;
  }

  /** Whether `adapter` is this chain's configured row of `kind` and the registry lists it, read at `options`' block or the tip. */
  async function isAdapterLive(adapter: Hex, kind: AccountKind, options?: BlockReadOptions): Promise<boolean> {
    const live = delegationAdapterOfKind(await readLiveDelegationAdapters(options), kind);
    return live !== undefined && sameAddress(live, adapter);
  }

  /** Refuses `adapter` unless {@link isAdapterLive} holds for `kind`. */
  async function assertAdapterLive(adapter: Hex, kind: AccountKind, options?: BlockReadOptions): Promise<void> {
    if (!(await isAdapterLive(adapter, kind, options)))
      throw new Error(`${adapter} is not the live configured ${kind} adapter`);
  }

  async function predictSafe(eoa: Hex): Promise<Hex> {
    if (!isAddress(eoa, { strict: false })) throw new Error(`owner must be an address, got ${eoa}`);
    const safe = requireSafeAddresses();
    const proxyCreationCode = (await cfg.publicClient.readContract({
      address: safe.proxyFactory,
      abi: SAFE_PROXY_FACTORY_ABI,
      functionName: "proxyCreationCode",
    })) as Hex;
    if (proxyCreationCode === "0x")
      throw new Error(`Safe proxy factory ${safe.proxyFactory} returned empty proxy creation code`);
    return predictSafeAddress({
      proxyFactory: safe.proxyFactory,
      singleton: safe.singleton,
      singletonL2: safe.singletonL2,
      toL2Setup: safe.toL2Setup,
      proxyCreationCode,
      owner: eoa,
    });
  }

  async function isWalletDeployed(aa: Hex, options?: BlockReadOptions): Promise<boolean> {
    const code = await readAtBlock(
      options,
      (blockNumber) => cfg.publicClient.getCode({ address: aa, ...(blockNumber === undefined ? {} : { blockNumber }) }),
      isEmptyCode,
    );
    return !isEmptyCode(code);
  }

  /**
   * Pins the client's own reads after its own write at `writeBlock`: one
   * {@link READ_AFTER_WRITE_DEADLINE_MS} deadline from now covers the block
   * choice and every read, and the Safe is known to have code.
   */
  async function pinReadsAfterOwnWrite(writeBlock: bigint | null): Promise<BlockReadOptions> {
    const deadline = Date.now() + READ_AFTER_WRITE_DEADLINE_MS;
    return {
      block: await resolveReadBlock(cfg.publicClient, writeBlock, { deadline }),
      deadline,
      targetHasCode: true,
    };
  }

  async function readLiveDelegationAdapters(options?: BlockReadOptions): Promise<DelegationAdapters> {
    return readLiveConfiguredAdapters(cfg.publicClient, cfg.addresses.anafiRegistry, cfg.delegationAdapters, options);
  }

  async function readAccountAdapter(aa: Hex, options?: BlockReadOptions): Promise<Hex | null> {
    return readClassifiedAccountAdapter({
      publicClient: cfg.publicClient,
      registry: cfg.addresses.anafiRegistry,
      configured: cfg.delegationAdapters,
      account: aa,
      options,
    });
  }

  /** Classifies `account` for the ERC20Allow leg against this chain's configured rows, every read at one block: `options`' block, or the uncached tip. With no `erc20_allow` row it answers `"leg_not_live"` and reads nothing. */
  async function classifyErc20AllowAccount(account: Hex, options?: BlockReadOptions): Promise<Erc20AllowAccountClass> {
    if (cfg.delegationAdapters.erc20_allow === undefined) return "leg_not_live";
    return classifyErc20AllowAccountAtBlock({
      publicClient: cfg.publicClient,
      registry: cfg.addresses.anafiRegistry,
      configured: cfg.delegationAdapters,
      account,
      at: options ?? (await cfg.publicClient.getBlockNumber({ cacheTime: 0 })),
    });
  }

  /** Reads the ERC20Allow delegation of `params.account` through this chain's public client, every read at one block: `options`' block, or the uncached tip. */
  async function readErc20AllowDelegation(params: {
    account: Hex;
    adapter: Hex;
    tokens: readonly Hex[];
    options?: BlockReadOptions;
  }): Promise<Erc20AllowDelegation> {
    return readErc20AllowDelegationAtBlock({
      publicClient: cfg.publicClient,
      adapter: params.adapter,
      account: params.account,
      tokens: params.tokens,
      at: params.options ?? (await cfg.publicClient.getBlockNumber({ cacheTime: 0 })),
    });
  }

  async function readErc20AllowSwapSupport(): Promise<Erc20AllowSwapSupport> {
    const adapter = delegationAdapterOfKind(cfg.delegationAdapters, "erc20_allow");
    if (adapter === undefined) return "not_served";
    return readAdapterSwapSupport({ publicClient: cfg.publicClient, adapter });
  }

  async function readDslCommitmentAtBlock(
    aa: Hex,
    at: bigint | BlockReadOptions | undefined,
  ): Promise<OnChainDsl | null> {
    const [hash, version] = (await readAtBlock(at, (blockNumber) =>
      cfg.publicClient.readContract({
        address: cfg.addresses.dslRegistry,
        abi: ANAFI_DSL_REGISTRY_ABI,
        functionName: "commitments",
        args: [aa],
        ...(blockNumber === undefined ? {} : { blockNumber }),
      }),
    )) as [Hex, bigint];
    return version === 0n ? null : { hash, version: Number(version) };
  }

  async function readDslCommitment(aa: Hex): Promise<OnChainDsl | null> {
    return readDslCommitmentAtBlock(aa, undefined);
  }

  async function readEngineSyncedHeight(): Promise<bigint | null> {
    try {
      const response = await fetchImpl(`${cfg.backendUrl}/health/deep`, {
        signal: AbortSignal.timeout(ENGINE_HEALTH_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      if (typeof body !== "object" || body === null || !("engine" in body)) return null;
      const { engine } = body;
      if (typeof engine !== "object" || engine === null || !("synced_block_height" in engine)) return null;
      const height = engine.synced_block_height;
      return typeof height === "number" && Number.isSafeInteger(height) && height >= 0 ? BigInt(height) : null;
    } catch {
      return null;
    }
  }

  async function recover(params: { aa: Hex; eoa: Hex }): Promise<RecoveredUserState> {
    const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16))).slice(2);
    const issuedAt = new Date().toISOString();
    const domain = cfg.siweDomain ?? window.location.host;
    const siweMessage = renderSiweMessage({
      domain,
      address: params.eoa,
      statement: "Sign in to Anafi to recover your wallet state.",
      uri: `https://${domain}`,
      chainId: cfg.chainId,
      nonce,
      issuedAt,
    });
    const signature = await cfg.walletClient.signMessage({ account: params.eoa, message: siweMessage });
    const plaintext = new TextEncoder().encode(JSON.stringify({ aa: params.aa, siwe_message: siweMessage, signature }));
    const { sealed, secret } = await sealRequest(await readEngineEncKey(), CONFIDENTIAL_CALL_REQUEST_INFO, plaintext);
    const sealedResponse = readSealedResponse(
      await postJson(`/api/wallets/${params.aa}/recover`, { sealed }),
      "recover reply",
    );
    const opened = await openResponse(secret, sealedResponse);
    const payload = JSON.parse(new TextDecoder().decode(opened)) as RecoverResponsePayload;
    await assertRecoverResponseSignedByEngine({
      nonce,
      state: payload.state,
      engineSig: payload.engine_sig,
      engineSigKey: await readEngineSigKey(),
    });
    assertRecoveredTenantValid(payload.state);
    return payload.state;
  }

  async function skipRedemption(params: { aa: Hex; eoa: Hex; redemptionId: Hex }): Promise<RedemptionSkipResult> {
    const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16))).slice(2);
    const issuedAt = new Date().toISOString();
    const domain = cfg.siweDomain ?? window.location.host;
    const siweMessage = renderSiweMessage({
      domain,
      address: params.eoa,
      statement: "Sign in to Anafi to skip one payment.",
      uri: `https://${domain}`,
      chainId: cfg.chainId,
      nonce,
      issuedAt,
      resources: [redemptionSkipSiweResourceUri(params.aa, params.redemptionId)],
    });
    const signature = await cfg.walletClient.signMessage({ account: params.eoa, message: siweMessage });
    const plaintext = new TextEncoder().encode(JSON.stringify({ aa: params.aa, siwe_message: siweMessage, signature }));
    const { sealed, secret } = await sealRequest(await readEngineEncKey(), CONFIDENTIAL_CALL_REQUEST_INFO, plaintext);
    const path = `/api/wallets/${params.aa}/redemptions/${params.redemptionId}/skip`;
    const route = `POST ${cfg.backendUrl}${path}`;
    let response: Response;
    try {
      response = await postJsonForOkResponse(path, { sealed }, undefined, REDEMPTION_SKIP_REQUEST_TIMEOUT_MS);
    } catch (error) {
      if (!(error instanceof BackendRequestError)) throw error;
      // The backend can have forwarded the skip: an answer that does not read
      // or decode, and a server failure other than 503, leave its result open.
      const { status, responseText } = error;
      const outcomeUnknown = () =>
        new RedemptionSkipOutcomeUnknownError({ route, status, responseText, cause: error.cause ?? error });
      if (status === null || error instanceof BackendResponseUnreadableError) throw outcomeUnknown();
      if (status >= 500 && status !== 503) throw outcomeUnknown();
      if (status === 404 || status === 409) {
        const refusal = readRedemptionSkipRefusal(responseText);
        if (!refusal) throw outcomeUnknown();
        throw new RedemptionSkipRefusedError({ route, status, responseText, ...refusal });
      }
      throw error;
    }
    try {
      const reply: unknown = await response.json();
      const opened = await openResponse(secret, readSealedResponse(responseRecord(reply, route).sealed, route));
      const payload = responseRecord(JSON.parse(new TextDecoder().decode(opened)) as unknown, `${route} opened reply`);
      if (!isOutboxTaskStatus(payload.status)) throw new Error(`${route} opened reply: unknown task status`);
      const cause = payload.withdrawal_cause ?? null;
      if (cause !== null && !isOutboxTaskWithdrawalCause(cause)) {
        throw new Error(`${route} opened reply: unknown withdrawal cause`);
      }
      return { status: payload.status, withdrawalCause: cause };
    } catch (error) {
      throw new RedemptionSkipOutcomeUnknownError({ route, status: response.status, responseText: "", cause: error });
    }
  }

  async function requestNotificationEmailCode(params: {
    aa: Hex;
    adapter: Hex;
    email: string;
    eoa: Hex;
  }): Promise<NotificationEmailCodeRequestReply> {
    const canonicalEmail = canonicalNotificationEmail(params.email);
    if (canonicalEmail === null)
      throw new Error("notification email must be a bare ASCII address without whitespace or display-name syntax");
    const now = Date.now();
    const domain = cfg.siweDomain ?? window.location.host;
    const siweMessage = notificationEmailCodeSiweMessage({
      domain,
      uri: `https://${domain}`,
      owner: params.eoa,
      chainId: cfg.chainId,
      nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))).slice(2),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SIWE_REQUEST_TTL_MS).toISOString(),
      aa: params.aa,
      canonicalEmail,
    });
    const signature = await cfg.walletClient.signMessage({ account: params.eoa, message: siweMessage });
    const plaintext = new TextEncoder().encode(
      JSON.stringify({ adapter: params.adapter, email: params.email, siwe_message: siweMessage, signature }),
    );
    const { sealed, secret } = await sealRequest(
      await readEngineEncKey(),
      notificationEmailSealInfo("request_code", cfg.network, params.aa),
      plaintext,
    );
    const sealedReply = readSealedResponse(
      await postJson(`/api/wallets/${params.aa}/notification_email/request_code`, { sealed }),
      "notification-email request reply",
    );
    const reply = readNotificationEmailCodeRequestReply(
      JSON.parse(new TextDecoder().decode(await openResponse(secret, sealedReply))) as unknown,
    );
    if (!sameAddress(reply.aa, params.aa))
      throw new Error(`notification-email request reply named ${reply.aa}, not ${params.aa}`);
    return reply;
  }

  async function verifyNotificationEmailCode(params: {
    aa: Hex;
    codeToken: string;
    code: string;
  }): Promise<NotificationEmailCodeVerifyReply> {
    const plaintext = new TextEncoder().encode(JSON.stringify({ code_token: params.codeToken, code: params.code }));
    const { sealed, secret } = await sealRequest(
      await readEngineEncKey(),
      notificationEmailSealInfo("verify_code", cfg.network, params.aa),
      plaintext,
    );
    const sealedReply = readSealedResponse(
      await postJson(`/api/wallets/${params.aa}/notification_email/verify_code`, { sealed }),
      "notification-email verify reply",
    );
    const reply = readNotificationEmailCodeVerifyReply(
      JSON.parse(new TextDecoder().decode(await openResponse(secret, sealedReply))) as unknown,
    );
    if (!sameAddress(reply.aa, params.aa))
      throw new Error(`notification-email verify reply named ${reply.aa}, not ${params.aa}`);
    return reply;
  }

  async function sendPayReceiptEmail(params: PayReceiptEmailParams): Promise<PayReceiptEmailOutcome> {
    return readPayReceiptEmailReply(await postJson("/api/pay/receipt_email", payReceiptEmailRequestBody(params)));
  }

  /** Whether the backend pays for an owner operation of `aa`: fees are off, or `aa` has a sponsor. */
  async function isOwnerOperationRelayed(aa: Hex): Promise<boolean> {
    const sponsorship = await fetchWalletSponsorship(cfg.backendUrl, aa, fetchImpl);
    return !sponsorship.feesOn || sponsorship.sponsored;
  }

  /**
   * Whether the backend pays for a revoke of `safe`. A failed sponsorship read
   * selects the owner-sent revoke, which needs no backend, so the exit does
   * not depend on the engine. That fallback refuses when `eoa` holds no gas.
   */
  async function isRevokeRelayed(safe: Hex, eoa: Hex): Promise<boolean> {
    try {
      return await isOwnerOperationRelayed(safe);
    } catch (sponsorshipError) {
      let balanceWei: bigint;
      try {
        balanceWei = await cfg.publicClient.getBalance({ address: eoa });
      } catch (balanceError) {
        throw new Error(
          `This deployment could not say whether it pays for the revoke, and the balance of owner ${eoa} could not be read: ${String(balanceError)}`,
          {
            cause: sponsorshipError,
          },
        );
      }
      if (balanceWei === 0n) {
        throw new Error(
          `This deployment could not say whether it pays for the revoke, and owner ${eoa} holds no gas to send it. ${SELF_FUNDED_REVOKE_HINT}`,
          {
            cause: sponsorshipError,
          },
        );
      }
      return false;
    }
  }

  /**
   * Sends `data` to `to` from the owner's EOA, runs `onSubmitted` with the
   * hash once the wallet returns it, and waits for the receipt of the
   * transaction that is mined in its place in the nonce order. It does not
   * read or judge the receipt: a reverted one and the receipt of a
   * replacement resolve too, and the caller reads it. The wallet client gets
   * `{ signal }` as its second argument only when `signal` is given. An
   * answer of the wallet that is not a 32-byte hex hash rejects before
   * `onSubmitted` and before any receipt read; the wallet can have sent the
   * transaction all the same.
   */
  async function sendOwnerTransactionAndAwaitReceipt(
    eoa: Hex,
    to: Hex,
    data: Hex,
    onSubmitted?: (txHash: Hex) => void,
    signal?: AbortSignal,
  ): Promise<MinedOwnerTransaction> {
    const transaction = { account: eoa, to, data };
    const submittedTxHash = await (signal === undefined
      ? cfg.walletClient.sendTransaction(transaction)
      : cfg.walletClient.sendTransaction(transaction, { signal }));
    assertBytes32Hex(submittedTxHash, "the transaction hash that the wallet answered");
    invokeSubmittedCallbackSafely(onSubmitted, submittedTxHash);
    const replacementReasons: OwnerTransactionReplacementReason[] = [];
    const rawReceipt = await cfg.publicClient.waitForTransactionReceipt({
      hash: submittedTxHash,
      timeout: OWNER_TRANSACTION_RECEIPT_TIMEOUT_MS,
      onReplaced: (replacement) => replacementReasons.push(readOwnerTransactionReplacementReason(replacement)),
    });
    return {
      submittedTxHash,
      rawReceipt,
      replacementReason: replacementReasons[replacementReasons.length - 1] ?? null,
    };
  }

  /** Sends `data` to `to` from the owner's EOA, runs `onSent` once the wallet returns the hash, and waits for a successful receipt. */
  async function sendOwnerTransaction(
    eoa: Hex,
    to: Hex,
    data: Hex,
    onSent?: () => void,
  ): Promise<{ txHash: Hex; receipt: TransactionOutcomeReceipt }> {
    const { submittedTxHash, rawReceipt } = await sendOwnerTransactionAndAwaitReceipt(eoa, to, data, () =>
      invokeSignedCallbackSafely(onSent),
    );
    const receipt = readTransactionOutcomeReceipt(rawReceipt, submittedTxHash);
    if (receipt.status !== "success") throw new Error(`owner transaction ${submittedTxHash} reverted`);
    return { txHash: submittedTxHash, receipt };
  }

  /** `POST /api/wallets/provision`: the backend deploys `eoa`'s 1-of-1 Safe and pays for it. */
  async function relayProvisionWallet(eoa: Hex): Promise<ProvisionWalletResult> {
    const provisioned = readProvisionWalletResult(await postJson("/api/wallets/provision", { eoa, kind: "safe_1of1" }));
    const confirmedBlock =
      provisioned.txHash === undefined ? null : await waitForRelayedTransaction(cfg.publicClient, provisioned.txHash);
    return { ...provisioned, confirmedBlock };
  }

  /**
   * Deploys `eoa`'s predicted Safe `safe` from `eoa` itself, with the factory
   * call whose arguments {@link predictSafe} derives from, and checks the code
   * at the receipt's block under the retry rule.
   */
  async function deployPredictedSafeFromOwner(safe: Hex, eoa: Hex): Promise<ProvisionWalletResult> {
    if (await isWalletDeployed(safe))
      return { aa: safe, accountKind: "safe_module", kind: "already_deployed", confirmedBlock: null };
    const release = requireSafeAddresses();
    const calldata = encodeFunctionData({
      abi: SAFE_PROXY_FACTORY_ABI,
      functionName: "createProxyWithNonce",
      args: [
        release.singleton,
        safeSetupInitializer({ owner: eoa, toL2Setup: release.toL2Setup, singletonL2: release.singletonL2 }),
        safeSaltNonce(eoa),
      ],
    });
    const { txHash, receipt } = await sendOwnerTransaction(eoa, release.proxyFactory, calldata);
    // The check is what proves the code, so an empty answer is not read as a node behind the block.
    if (
      !(await isWalletDeployed(safe, {
        block: receipt.blockNumber,
        deadline: Date.now() + READ_AFTER_WRITE_DEADLINE_MS,
      }))
    ) {
      throw new Error(`owner transaction ${txHash} did not deploy Safe ${safe}`);
    }
    return { aa: safe, accountKind: "safe_module", kind: "deployed", txHash, confirmedBlock: receipt.blockNumber };
  }

  async function provisionPredictedSafe(params: { safe: Hex; eoa: Hex }): Promise<ProvisionWalletResult> {
    const predicted = await predictSafe(params.eoa);
    if (!sameAddress(predicted, params.safe)) {
      throw new Error(`requested Safe ${params.safe} is not predicted Safe ${predicted}`);
    }
    if (!(await isOwnerOperationRelayed(predicted))) return deployPredictedSafeFromOwner(predicted, params.eoa);
    const provisioned = await relayProvisionWallet(params.eoa);
    if (!sameAddress(provisioned.aa, predicted)) {
      throw new Error(`provisioning returned ${provisioned.aa}, not predicted Safe ${predicted}`);
    }
    return provisioned;
  }

  async function sealDsl(
    account: Hex,
    adapter: Hex,
    yaml: string,
    salt: Hex,
    parent: OnChainDsl | null,
  ): Promise<{ sealed: SealedEnvelope; secret: ResponseSecret }> {
    return sealRequest(
      await readEngineEncKey(),
      dslSealInfo(cfg.network, account),
      dslStagePayload(adapter, salt, yaml, parent),
    );
  }

  async function openDslWarnings(
    secret: ResponseSecret,
    sealedWarnings: SealedResponse | undefined,
  ): Promise<DslStageWarning[]> {
    if (!sealedWarnings) return [];
    try {
      const opened = await openResponse(secret, sealedWarnings);
      const decoded: unknown = JSON.parse(new TextDecoder().decode(opened));
      const warnings = responseRecord(decoded, "stageDsl warnings").warnings;
      if (!Array.isArray(warnings)) return [];
      return warnings.every(isDslStageWarning)
        ? warnings.map(({ check, rule, message }) => ({ check, rule, message }))
        : [];
    } catch (error) {
      console.error("anafi-sdk: could not open the engine's DSL sanity findings", error);
      return [];
    }
  }

  function verifyDslEcho(label: string, staged: StagedDslReply, adapter: Hex, salt: Hex, yaml: string): void {
    if (!sameAddress(staged.adapter, adapter)) {
      throw new Error(`${label}: engine echoed adapter ${staged.adapter}, not requested adapter ${adapter}`);
    }
    const expected = dslCommitment(salt, yaml);
    if (staged.commitment.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(
        `${label}: commitment mismatch — engine echoed ${staged.commitment}, locally computed ${expected}`,
      );
    }
    const now = Math.floor(Date.now() / 1000);
    if (staged.attestationValidUntil <= now) throw new Error(`${label}: attestation already expired`);
    if (staged.attestationValidUntil > now + REASONABLE_ATTESTATION_WINDOW_SECS) {
      throw new Error(`${label}: attestation deadline is further out than a reasonable window`);
    }
  }

  /** Posts a sealed `yaml` stage, re-checks the engine's echo, and opens its sanity findings. */
  async function postDslStage(
    account: Hex,
    adapter: Hex,
    yaml: string,
    salt: Hex,
    sealed: SealedEnvelope,
    secret: ResponseSecret,
  ): Promise<{ reply: StagedDslReply; warnings: DslStageWarning[] }> {
    const reply = readStagedDslReply(await postJson(`/api/wallets/${account}/dsl/commit/stage`, { sealed }, secret));
    verifyDslEcho("stageDsl", reply, adapter, salt, yaml);
    return { reply, warnings: await openDslWarnings(secret, reply.sealedWarnings) };
  }

  async function readSafeModuleEnabled(safe: Hex, adapter: Hex, options?: BlockReadOptions): Promise<boolean> {
    return (await readAtBlock(options, (blockNumber) =>
      cfg.publicClient.readContract({
        address: safe,
        abi: SAFE_ABI,
        functionName: "isModuleEnabled",
        args: [adapter],
        blockNumber,
      }),
    )) as boolean;
  }

  async function readSafeNonce(safe: Hex, options?: BlockReadOptions): Promise<bigint> {
    return (await readAtBlock(options, (blockNumber) =>
      cfg.publicClient.readContract({ address: safe, abi: SAFE_ABI, functionName: "nonce", blockNumber }),
    )) as bigint;
  }

  async function assertSingleSignatureSafe(safe: Hex, eoa: Hex, options?: BlockReadOptions): Promise<void> {
    const [threshold, isOwner] = await Promise.all([
      readAtBlock(options, (blockNumber) =>
        cfg.publicClient.readContract({ address: safe, abi: SAFE_ABI, functionName: "getThreshold", blockNumber }),
      ) as Promise<bigint>,
      readAtBlock(options, (blockNumber) =>
        cfg.publicClient.readContract({
          address: safe,
          abi: SAFE_ABI,
          functionName: "isOwner",
          args: [eoa],
          blockNumber,
        }),
      ) as Promise<boolean>,
    ]);
    if (threshold !== 1n)
      throw new Error(
        `Safe ${safe} has threshold ${threshold}; this client can submit only single-owner Safe transactions`,
      );
    if (!isOwner) throw new Error(`${eoa} is not an owner of Safe ${safe}`);
  }

  async function readSafeModules(safe: Hex): Promise<Hex[]> {
    const modules: Hex[] = [];
    let cursor = SAFE_MODULE_LIST_SENTINEL;
    for (let page = 0; page < SAFE_MODULE_PAGE_LIMIT; page += 1) {
      const [entries, next] = (await cfg.publicClient.readContract({
        address: safe,
        abi: SAFE_ABI,
        functionName: "getModulesPaginated",
        args: [cursor, SAFE_MODULE_PAGE_SIZE],
      })) as [Hex[], Hex];
      modules.push(...entries);
      if (entries.length === 0 || sameAddress(next, SAFE_MODULE_LIST_SENTINEL) || sameAddress(next, zeroAddress))
        return modules;
      // `start` is exclusive, so the walk resumes after the last module this page returned.
      // From 1.4.1 on `next` is that module; on 1.3.0 it is the first module the page left out,
      // and resuming at it would skip it.
      cursor = entries[entries.length - 1];
    }
    throw new Error(`Safe ${safe} module list exceeded ${SAFE_MODULE_PAGE_LIMIT} pages`);
  }

  /**
   * Returns the block of `safe`'s `ExecutionSuccess` log over the SafeTx
   * `safeTxHash`, read in one log query from `fromBlock` to the uncached tip,
   * at most {@link RELAYED_SAFE_EXEC_LOG_SCAN_MAX_BLOCKS} blocks; `null` when
   * no such log is in that range. The query filters on the Safe and the event
   * topic only, so it matches each log layout that
   * {@link readSafeExecutionLogTxHash} reads. A log that the node removed in a
   * reorganization does not count. It rejects for a public client with no
   * `getLogs`, and when a read fails.
   */
  async function fetchSafeExecutionSuccessBlock(safe: Hex, safeTxHash: Hex, fromBlock: bigint): Promise<bigint | null> {
    const { publicClient } = cfg;
    if (publicClient.getLogs === undefined) throw new Error("this public client cannot read logs");
    const tip = await publicClient.getBlockNumber({ cacheTime: 0 });
    const lastAllowedBlock = fromBlock + RELAYED_SAFE_EXEC_LOG_SCAN_MAX_BLOCKS - 1n;
    const toBlock = tip < lastAllowedBlock ? tip : lastAllowedBlock;
    if (toBlock < fromBlock) return null;
    const logs = await publicClient.getLogs({
      address: safe,
      event: SAFE_EXECUTION_SUCCESS_EVENT_ABI,
      fromBlock,
      toBlock,
    });
    const execution = logs
      .map((log, index) => readScannedLog(log, `ExecutionSuccess scan log ${index}`))
      .find((scanned) => !scanned.removed && logsHoldSafeExecutionSuccess([scanned.log], safe, safeTxHash));
    return execution === undefined ? null : execution.blockNumber;
  }

  /**
   * Has the owner sign `tx` for `safe`, relays it through `sponsor_exec`, and
   * resolves from this client's own view of the chain, never from the relay's
   * `success` flag. The receipt of the relayed hash must succeed and hold the
   * Safe's `ExecutionSuccess` over the SafeTx hash of `tx`; else the write
   * rejects. With no receipt in time, the write resolves only on that log,
   * found by {@link fetchSafeExecutionSuccessBlock} from the tip read before
   * the relay request, with the log's block. With no such log, or when that
   * read fails, it rejects with an error that calls the outcome unconfirmed.
   */
  async function sponsorSafeExec(
    safe: Hex,
    tx: SafeTransaction,
    onStep?: () => void,
    onSigned?: () => void,
  ): Promise<SafeOwnerExecResult> {
    onStep?.();
    const signature = await cfg.walletClient.signTypedData(safeTxTypedData(safe, cfg.chainId, tx));
    invokeSignedCallbackSafely(onSigned);
    // The relay sends the signed calldata only after this request, so the transaction lands above this tip.
    const tipBeforeRelay = await cfg.publicClient.getBlockNumber({ cacheTime: 0 });
    const txHash = readSponsoredSafeExecTxHash(
      await postJson(`/api/wallets/${safe}/safe/sponsor_exec`, {
        network: cfg.network,
        account: safe,
        execTransactionCalldata: execTransactionCalldata(tx, signature),
      }),
    );
    const safeTxHash = safeTxSigningHash(safe, cfg.chainId, tx);
    const rawReceipt = await waitForRelayedTransactionReceipt(cfg.publicClient, txHash);
    if (rawReceipt === null) {
      // The relay reads the chain through another provider, so this client's RPC can miss the receipt of a
      // landed transaction. Only the Safe's own log over this SafeTx proves the write.
      const unconfirmed = `the outcome of relayed transaction ${txHash} for Safe transaction ${safeTxHash} of Safe ${safe} is unconfirmed: this client's RPC returned no receipt within ${RELAYED_TRANSACTION_RECEIPT_TIMEOUT_MS / 1000} s`;
      let executionBlock: bigint | null;
      try {
        executionBlock = await fetchSafeExecutionSuccessBlock(safe, safeTxHash, tipBeforeRelay);
      } catch (error) {
        throw new Error(
          `${unconfirmed}, and the read of its ExecutionSuccess log failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      if (executionBlock === null)
        throw new Error(`${unconfirmed}, and no ExecutionSuccess log of it was found from block ${tipBeforeRelay} on`);
      return { txHash, success: true, confirmedBlock: executionBlock };
    }
    const receipt = readTransactionOutcomeReceipt(rawReceipt, txHash);
    if (receipt.status !== "success") throw new Error(`relayed Safe transaction ${txHash} reverted`);
    if (!logsHoldSafeExecutionSuccess(receipt.logs, safe, safeTxHash)) {
      throw new Error(`relayed transaction ${txHash} did not execute Safe transaction ${safeTxHash} of Safe ${safe}`);
    }
    return { txHash, success: true, confirmedBlock: receipt.blockNumber };
  }

  /**
   * Lands the owner-authorized `tx` on `safe`. When `relayed`, the owner signs
   * the `SafeTx` and the backend's relay sends it. Otherwise `eoa` sends
   * `execTransaction` itself under {@link buildSafePreValidatedSignature},
   * with no typed-data prompt. `onStep` runs before the wallet prompt, and
   * `onSigned` after the wallet answers it.
   */
  async function executeSafeTransaction(params: {
    safe: Hex;
    eoa: Hex;
    tx: SafeTransaction;
    relayed: boolean;
    onStep?: () => void;
    onSigned?: () => void;
  }): Promise<SafeOwnerExecResult> {
    if (params.relayed) return sponsorSafeExec(params.safe, params.tx, params.onStep, params.onSigned);
    params.onStep?.();
    const calldata = execTransactionCalldata(params.tx, buildSafePreValidatedSignature(params.eoa));
    const { txHash, receipt } = await sendOwnerTransaction(params.eoa, params.safe, calldata, params.onSigned);
    // Defensive: the Safe transaction builders set `safeTxGas` and `gasPrice` to 0, so a failed
    // inner call reverts the whole transaction, and this event does not appear.
    const innerCallFailed = receipt.logs.some(
      (log) => sameAddress(log.address, params.safe) && log.topics[0] === SAFE_EXECUTION_FAILURE_TOPIC,
    );
    return { txHash, success: !innerCallFailed, confirmedBlock: receipt.blockNumber };
  }

  /** Refuses `adapter` unless it is this chain's configured one and admits `safe`, every read at `options`' block or the uncached tip. */
  async function assertSafeAdapter(
    safe: Hex,
    adapter: Hex,
    requireLive: boolean,
    options?: BlockReadOptions,
  ): Promise<void> {
    if (!cfg.delegationAdapters.safe || !sameAddress(cfg.delegationAdapters.safe, adapter)) {
      throw new Error(`${adapter} is not this chain's configured Safe adapter`);
    }
    const [at] = await Promise.all([
      options ?? cfg.publicClient.getBlockNumber({ cacheTime: 0 }),
      requireLive ? assertAdapterLive(adapter, "safe_module", options) : Promise.resolve(),
    ]);
    if (!(await accountMatchesSafeAdapter(cfg.publicClient, safe, adapter, at))) {
      throw new Error(`${safe} is not a Safe admitted by adapter ${adapter}`);
    }
  }

  async function enableSafeModule(params: { safe: Hex; eoa: Hex; adapter: Hex }): Promise<SafeOwnerExecResult> {
    await assertSafeAdapter(params.safe, params.adapter, true);
    const [relayed] = await Promise.all([
      isOwnerOperationRelayed(params.safe),
      assertSingleSignatureSafe(params.safe, params.eoa),
    ]);
    const tx = buildSafeCallTransaction(
      params.safe,
      buildSafeEnableModuleLeg(params.safe, params.adapter).calldata,
      await readSafeNonce(params.safe),
    );
    return executeSafeTransaction({ safe: params.safe, eoa: params.eoa, tx, relayed });
  }

  async function disableSafeModule(params: { safe: Hex; eoa: Hex; adapter: Hex }): Promise<SafeOwnerExecResult> {
    await assertSafeAdapter(params.safe, params.adapter, false);
    const relayed = await isRevokeRelayed(params.safe, params.eoa);
    if (relayed && !(await isAdapterLive(params.adapter, "safe_module"))) {
      throw new Error(
        `This deployment will not pay for the revoke because Safe adapter ${params.adapter} is not live. ${SELF_FUNDED_REVOKE_HINT}`,
      );
    }
    await assertSingleSignatureSafe(params.safe, params.eoa);
    const predecessor = previousSafeModule(await readSafeModules(params.safe), params.adapter);
    if (!predecessor) throw new Error(`${params.safe} does not have adapter ${params.adapter} enabled`);
    const leg = buildSafeDisableModuleLeg(params.safe, params.adapter, predecessor);
    const tx = buildSafeCallTransaction(leg.target, leg.calldata, await readSafeNonce(params.safe));
    return executeSafeTransaction({ safe: params.safe, eoa: params.eoa, tx, relayed });
  }

  async function executeSafeOwnerCalls(params: {
    safe: Hex;
    eoa: Hex;
    legs: readonly SafeBatchLeg[];
    onSigned?: () => void;
    minReadBlock?: bigint | null;
    ownerSent?: boolean;
  }): Promise<SafeOwnerExecResult> {
    const [firstLeg] = params.legs;
    if (!firstLeg) throw new Error("a Safe owner operation needs at least one call");
    const readsAt =
      params.minReadBlock === undefined || params.minReadBlock === null
        ? undefined
        : await pinReadsAfterOwnWrite(params.minReadBlock);
    const [relayed] = await Promise.all([
      params.ownerSent === true ? false : isOwnerOperationRelayed(params.safe),
      assertSingleSignatureSafe(params.safe, params.eoa, readsAt),
    ]);
    const nonce = await readSafeNonce(params.safe, readsAt);
    // One call goes out as a plain Safe transaction: MultiSend is for 2 or more, and the batch builder refuses a batch of 1.
    const tx =
      params.legs.length === 1
        ? buildSafeCallTransaction(firstLeg.target, firstLeg.calldata, nonce)
        : buildSafeBatchTransaction(requireSafeAddresses().multiSend, params.legs, nonce);
    return executeSafeTransaction({ safe: params.safe, eoa: params.eoa, tx, relayed, onSigned: params.onSigned });
  }

  async function stageDsl(params: StageDslParams): Promise<StagedSafeDsl> {
    const [{ enableAdapter, minReadBlock }, { sealed, secret }] = await Promise.all([
      (async () => {
        // After a provision the checks read at or above its block, and the Safe has code there.
        let checksAt: BlockReadOptions | undefined;
        let provisionBlock: bigint | null = null;
        if (params.write === "arm" && !(await isWalletDeployed(params.safe))) {
          provisionBlock = (await provisionPredictedSafe({ safe: params.safe, eoa: params.eoa })).confirmedBlock;
          try {
            params.onProvisioned?.(provisionBlock);
          } catch (error) {
            console.warn("onProvisioned() threw; continuing the stage", error);
          }
          checksAt = await pinReadsAfterOwnWrite(provisionBlock);
        }
        const [, , moduleEnabled] = await Promise.all([
          assertSafeAdapter(params.safe, params.adapter, true, checksAt),
          assertSingleSignatureSafe(params.safe, params.eoa, checksAt),
          readSafeModuleEnabled(params.safe, params.adapter, checksAt),
        ]);
        if (params.write === "update" && !moduleEnabled) {
          throw new Error(`Safe ${params.safe} has not enabled adapter ${params.adapter}`);
        }
        return { enableAdapter: params.write === "arm" && !moduleEnabled, minReadBlock: provisionBlock };
      })(),
      sealDsl(params.safe, params.adapter, params.yaml, params.salt, params.parent),
    ]);
    const { reply, warnings } = await postDslStage(
      params.safe,
      params.adapter,
      params.yaml,
      params.salt,
      sealed,
      secret,
    );
    return {
      safe: params.safe,
      eoa: params.eoa,
      adapter: params.adapter,
      yaml: params.yaml,
      salt: params.salt,
      commitment: reply.commitment,
      engineSig: reply.engineSig,
      attestationValidUntilUnixSeconds: reply.attestationValidUntil,
      enableAdapter,
      warnings,
      minReadBlock,
    };
  }

  /**
   * Whether the engine attestation that ends at `attestationValidUntilUnixSeconds`
   * counts as lapsed: when no more than `marginSeconds` remain, so that a
   * commit sent now could revert.
   */
  function hasStagedAttestationLapsed(attestationValidUntilUnixSeconds: number, marginSeconds: number): boolean {
    return attestationValidUntilUnixSeconds - marginSeconds <= Math.floor(Date.now() / 1000);
  }

  /** Refuses a staged document whose engine attestation has lapsed: a commit of it would revert. `method` names the caller in the text. */
  function assertStagedAttestationNotLapsed(method: string, attestationValidUntilUnixSeconds: number): void {
    if (hasStagedAttestationLapsed(attestationValidUntilUnixSeconds, 0)) {
      throw new Error(`${method}: the engine's attestation over this staged document has lapsed; stage it again`);
    }
  }

  async function commitStagedDsl({
    staged,
    onStep,
    onSigned,
  }: {
    staged: StagedSafeDsl;
    onStep?: (step: "safe") => void;
    onSigned?: () => void;
  }): Promise<DslCommitSubmitResult> {
    assertStagedAttestationNotLapsed("commitStagedDsl", staged.attestationValidUntilUnixSeconds);
    const commitLeg = buildSafeDslCommitLeg({
      dslRegistry: cfg.addresses.dslRegistry,
      adapter: staged.adapter,
      commitment: staged.commitment,
      validUntil: BigInt(staged.attestationValidUntilUnixSeconds),
      engineSig: staged.engineSig,
    });
    const nonceRead =
      staged.minReadBlock === null
        ? readSafeNonce(staged.safe)
        : pinReadsAfterOwnWrite(staged.minReadBlock).then((at) => readSafeNonce(staged.safe, at));
    const [nonce, relayed] = await Promise.all([nonceRead, isOwnerOperationRelayed(staged.safe)]);
    const tx = staged.enableAdapter
      ? buildSafeBatchTransaction(
          requireSafeAddresses().multiSend,
          [buildSafeEnableModuleLeg(staged.safe, staged.adapter), commitLeg],
          nonce,
        )
      : buildSafeCallTransaction(commitLeg.target, commitLeg.calldata, nonce);
    const result = await executeSafeTransaction({
      safe: staged.safe,
      eoa: staged.eoa,
      tx,
      relayed,
      onStep: () => invokeStepCallbackSafely(onStep, "safe"),
      onSigned,
    });
    return {
      txHash: result.txHash,
      kind: result.success ? "committed" : "inner_reverted",
      confirmedBlock: result.confirmedBlock,
    };
  }

  /** Refuses `adapter` unless it is this chain's configured `erc20_allow` row. */
  function assertErc20AllowAdapter(adapter: Hex): void {
    const configured = delegationAdapterOfKind(cfg.delegationAdapters, "erc20_allow");
    if (configured === undefined || !sameAddress(configured, adapter))
      throw new Error(`${adapter} is not this chain's configured ERC20Allow adapter`);
  }

  /**
   * Sends each of `transactions` from `account`, in order: each after its
   * `announce` and after the receipt of the one before it. `onConfirmed` gets
   * the block of each successful receipt as it arrives.
   */
  async function sendErc20AllowOwnerTransactions(
    account: Hex,
    transactions: readonly { to: Hex; data: Hex; announce?: () => void }[],
    onConfirmed: ((confirmedBlock: bigint) => void) | undefined,
  ): Promise<Erc20AllowOwnerTransactionsResult> {
    const txHashes: Hex[] = [];
    let confirmedBlock: bigint | null = null;
    for (const transaction of transactions) {
      transaction.announce?.();
      const { txHash, receipt } = await sendOwnerTransaction(account, transaction.to, transaction.data);
      txHashes.push(txHash);
      confirmedBlock = receipt.blockNumber;
      invokeConfirmedCallbackSafely(onConfirmed, receipt.blockNumber);
    }
    return { txHashes, confirmedBlock };
  }

  /**
   * Applies the whole decision of `findErc20AllowDocumentRefusal` to the text
   * of `document` for this chain and its adapter, and answers tokens(D) with
   * their contracts. For a staged value it first recomputes
   * `dslCommitment(salt, yaml)`, the function of the stage's echo check, and
   * throws {@link Erc20AllowStagedDocumentMismatchError} when the staged
   * `commitment` differs. It reads the actions of the text one time, and
   * first reads the tokens with `readErc20AllowDocumentTokensFromActions`,
   * which throws each token cause ({@link Erc20AllowSpentTokenUnnamedError}
   * for an unreadable document or an unnamed send or swap input, also an
   * arithmetic one that the engine accepts, {@link Erc20AllowNativeSwapTokenError},
   * and an `Error` for a bought token that is not configured or a native
   * send), a document with no fee token and a token with no contract. A staged
   * value whose `tokens` are not these tokens, in order, throws
   * {@link Erc20AllowStagedDocumentMismatchError}. Past it the reader names
   * each action, so each `exchange` is among its swaps; only then does a
   * document with a swap read `swapExecutor()`. The zero executor or a revert
   * throws {@link Erc20AllowSwapsNotServedError}, and each other failed read
   * throws {@link Erc20AllowSwapSupportUnreadError}. The stage, the commit and
   * both forms of the subscription setup call it before any request and any
   * prompt.
   */
  async function readAcceptedErc20AllowDocumentTokens(document: Erc20AllowDecisionDocument): Promise<Erc20Token[]> {
    const { yaml, adapter } = document.kind === "staged" ? document.staged : document;
    if (
      document.kind === "staged" &&
      dslCommitment(document.staged.salt, yaml).toLowerCase() !== document.staged.commitment.toLowerCase()
    )
      throw new Erc20AllowStagedDocumentMismatchError("commitment");
    const actionTokens = documentActionTokens(yaml);
    const tokens = readErc20AllowDocumentTokensFromActions(actionTokens, cfg.native, cfg.erc20s);
    // The read above refused every answer but `named`; a document that it cannot name never reaches the adapter.
    if (actionTokens.kind !== "named") throw new Erc20AllowSpentTokenUnnamedError(null);
    if (
      document.kind === "staged" &&
      (document.staged.tokens.length !== tokens.length ||
        document.staged.tokens.some(({ address }, index) => !sameAddress(address, tokens[index].address)))
    )
      throw new Erc20AllowStagedDocumentMismatchError("tokens");
    const swapSupport =
      actionTokens.swaps.length === 0
        ? null
        : await readAdapterSwapSupport({ publicClient: cfg.publicClient, adapter });
    const refusal = findErc20AllowDocumentRefusalFromActions(actionTokens, {
      native: cfg.native,
      erc20s: cfg.erc20s,
      swapSupport,
    });
    if (refusal === null) return tokens;
    if (refusal.kind === "swaps_not_served") throw new Erc20AllowSwapsNotServedError(refusal.rule, adapter);
    throw new Error(`the document is refused for ERC20Allow: ${refusal.kind}`);
  }

  /** Refuses a wallet client that cannot report its connected account and its chain. */
  function assertWalletReportsIdentity(
    wallet: AnafiWalletClient,
  ): asserts wallet is AnafiWalletClient & Required<Pick<AnafiWalletClient, "getAddresses" | "getChainId">> {
    if (wallet.getAddresses === undefined || wallet.getChainId === undefined)
      throw new Error("this wallet client cannot report its account and chain, which a payment needs");
  }

  /**
   * Answers why an owner operation for `owner` must not ask the wallet now,
   * or `null` when it can: the caller's signal is aborted, or the wallet is
   * on another chain than this client, or its connected account is not
   * `owner`. It throws for a wallet client with no identity readers.
   */
  async function readOwnerRequestStopReason(
    owner: Hex,
    signal: AbortSignal | undefined,
  ): Promise<OwnerRequestStopReason | null> {
    if (signal?.aborted) return "cancelled";
    const wallet = cfg.walletClient;
    assertWalletReportsIdentity(wallet);
    const [addresses, chainId] = await Promise.all([wallet.getAddresses(), wallet.getChainId()]);
    if (signal?.aborted) return "cancelled";
    if (chainId !== cfg.chainId) return "wallet_on_other_chain";
    if (addresses.length === 0 || !sameAddress(addresses[0], owner)) return "wallet_on_other_account";
    return null;
  }

  /**
   * Runs one wallet request of `owner` once {@link readOwnerRequestStopReason}
   * answers no reason. After the stop checks, `lastCheckBeforeRequest` runs as
   * the last condition before the request: a refusal that it answers is the
   * answer, and nothing is requested. `onRequested` runs just before the
   * request, the request waits for the promise that it returns, the signal is
   * checked again after it, and then `ask` asks the wallet. An `ask` that
   * throws `OwnerRequestCancelledError` answers
   * `stopped_before_request`; each other failure rejects.
   */
  async function runOwnerWalletRequest<Answer, LastCheckRefusal = never>(request: {
    owner: Hex;
    signal: AbortSignal | undefined;
    lastCheckBeforeRequest?: () => LastCheckRefusal | null;
    onRequested: (() => void | Promise<void>) | undefined;
    ask: () => Promise<Answer>;
  }): Promise<
    | { kind: "stopped_before_request"; reason: OwnerRequestStopReason }
    | LastCheckRefusal
    | { kind: "answered"; answer: Answer }
  > {
    const stopReason = await readOwnerRequestStopReason(request.owner, request.signal);
    if (stopReason !== null) return { kind: "stopped_before_request", reason: stopReason };
    const refusal = request.lastCheckBeforeRequest?.() ?? null;
    if (refusal !== null) return refusal;
    await invokeRequestedCallbackSafely(request.onRequested);
    if (request.signal?.aborted) return { kind: "stopped_before_request", reason: "cancelled" };
    try {
      return { kind: "answered", answer: await request.ask() };
    } catch (error) {
      if (error instanceof OwnerRequestCancelledError) return { kind: "stopped_before_request", reason: "cancelled" };
      throw error;
    }
  }

  async function sendErc20Payment(params: SendErc20PaymentParams): Promise<Erc20PaymentOutcome> {
    const request = await runOwnerWalletRequest({
      owner: params.payer,
      signal: params.signal,
      onRequested: params.onRequested,
      ask: () =>
        sendOwnerTransactionAndAwaitReceipt(
          params.payer,
          params.token,
          buildErc20TransferCalldata(params.payee, params.amount),
          params.onSubmitted,
          params.signal,
        ),
    });
    if (request.kind === "stopped_before_request") return request;
    return readErc20PaymentOutcome(
      request.answer,
      { token: params.token, from: params.payer, to: params.payee, amount: params.amount },
      params.lowestPaymentBlock,
    );
  }

  /**
   * Refuses the class that the classifier answered for `account` under the
   * configured `adapter`: `leg_not_live`, when the registry does not list the
   * adapter, and each class that the leg does not serve.
   */
  function assertErc20AllowAccountServed(accountClass: Erc20AllowAccountClass, adapter: Hex, account: Hex): void {
    if (accountClass === "leg_not_live") throw new Error(`${adapter} is not the live configured erc20_allow adapter`);
    if (!isServedErc20AllowAccountClass(accountClass))
      throw new Error(`${account} is not an address the ERC20Allow leg serves`);
  }

  async function stageErc20AllowDsl(callerParams: StageErc20AllowDslParams): Promise<StagedErc20AllowDsl> {
    // The checks, the seal and the stage request read this copy: a later change to the caller's object reaches none.
    const params = deepCopyPlainValue(callerParams);
    assertErc20AllowAdapter(params.adapter);
    const tokens = await readAcceptedErc20AllowDocumentTokens({
      kind: "stage_request",
      yaml: params.yaml,
      adapter: params.adapter,
    });
    const tokenAddresses = tokens.map(({ address }) => address);
    const [delegation, { sealed, secret }] = await Promise.all([
      (async () => {
        const at = await cfg.publicClient.getBlockNumber({ cacheTime: 0 });
        const [accountClass, delegationAtTip] = await Promise.all([
          classifyErc20AllowAccountAtBlock({
            publicClient: cfg.publicClient,
            registry: cfg.addresses.anafiRegistry,
            configured: cfg.delegationAdapters,
            account: params.account,
            at,
          }),
          readErc20AllowDelegationAtBlock({
            publicClient: cfg.publicClient,
            adapter: params.adapter,
            account: params.account,
            tokens: tokenAddresses,
            at,
          }),
        ]);
        // The adapter is the configured row, so the classifier's registry read is its live check.
        assertErc20AllowAccountServed(accountClass, params.adapter, params.account);
        return delegationAtTip;
      })(),
      sealDsl(params.account, params.adapter, params.yaml, params.salt, params.parent),
    ]);
    // The commit's approvals lift each allowance of 0, and the planned cap replaces the cap of its token,
    // but neither lifts the block.
    const { plannedCap } = params;
    const delegationAfterApprovals = {
      ...delegation,
      tokens: delegation.tokens.map((row) => ({
        ...row,
        allowance: row.allowance === 0n ? ERC20_ALLOW_UNLIMITED_ALLOWANCE : row.allowance,
        cap:
          plannedCap !== undefined && sameAddress(row.token, plannedCap.token)
            ? erc20AllowCapAfterSetCaps(row.cap, plannedCap)
            : row.cap,
      })),
    };
    const notLiveReason = erc20AllowNotLiveReason(delegationAfterApprovals, tokenAddresses);
    if (notLiveReason !== null) throw new Erc20AllowNotLiveError(notLiveReason);
    const { reply, warnings } = await postDslStage(
      params.account,
      params.adapter,
      params.yaml,
      params.salt,
      sealed,
      secret,
    );
    return {
      account: params.account,
      adapter: params.adapter,
      yaml: params.yaml,
      salt: params.salt,
      commitment: reply.commitment,
      engineSig: reply.engineSig,
      attestationValidUntilUnixSeconds: reply.attestationValidUntil,
      warnings,
      tokens,
      approvals: tokens.filter(({ address }) =>
        delegation.tokens.some((row) => sameAddress(row.token, address) && row.allowance === 0n),
      ),
    };
  }

  async function commitStagedErc20AllowDsl({
    staged: callerStaged,
    onStep,
    onSigned,
    onConfirmed,
  }: {
    staged: StagedErc20AllowDsl;
    onStep?: (step: Erc20AllowCommitStep) => void;
    onSigned?: () => void;
    onConfirmed?: (confirmedBlock: bigint) => void;
  }): Promise<DslCommitSubmitResult> {
    // The checks and each request read this copy, and no callback gets it: a later change to the caller's
    // object reaches neither.
    const staged = deepCopyPlainValue(callerStaged);
    assertErc20AllowAdapter(staged.adapter);
    assertStagedAttestationNotLapsed("commitStagedErc20AllowDsl", staged.attestationValidUntilUnixSeconds);
    // The adapter can stop running swaps after the stage, and a staged document can come from another client,
    // so the decision also binds its commitment and its tokens to its text.
    await readAcceptedErc20AllowDocumentTokens({ kind: "staged", staged });
    // The owner can revoke or approve elsewhere after the stage, so the
    // allowance of each token of tokens(D) is read again, all at one tip block.
    const tokens = staged.tokens.map(({ address }) => address);
    const at = await cfg.publicClient.getBlockNumber({ cacheTime: 0 });
    const allowances = await readErc20AllowAllowances({
      publicClient: cfg.publicClient,
      adapter: staged.adapter,
      account: staged.account,
      tokens,
      at,
    });
    // The tip and allowance reads can wait on a slow node; no approval is asked for a lapsed attestation.
    assertStagedAttestationNotLapsed("commitStagedErc20AllowDsl", staged.attestationValidUntilUnixSeconds);
    for (const token of tokens.filter((_, index) => allowances[index] === 0n)) {
      invokeStepCallbackSafely(onStep, { kind: "approve", token });
      const { receipt } = await sendOwnerTransaction(
        staged.account,
        token,
        buildErc20ApproveCalldata(staged.adapter, ERC20_ALLOW_UNLIMITED_ALLOWANCE),
      );
      invokeConfirmedCallbackSafely(onConfirmed, receipt.blockNumber);
    }
    // Each receipt wait and each prompt above can take minutes.
    assertStagedAttestationNotLapsed("commitStagedErc20AllowDsl", staged.attestationValidUntilUnixSeconds);
    const commit = buildErc20AllowCommitTransaction({
      owner: staged.account,
      dslRegistry: cfg.addresses.dslRegistry,
      commitment: staged.commitment,
      validUntil: BigInt(staged.attestationValidUntilUnixSeconds),
      engineSig: staged.engineSig,
      adapter: staged.adapter,
    });
    invokeStepCallbackSafely(onStep, { kind: "commit" });
    const { txHash, receipt } = await sendOwnerTransaction(commit.from, commit.to, commit.data, onSigned);
    invokeConfirmedCallbackSafely(onConfirmed, receipt.blockNumber);
    return { txHash, kind: "committed", confirmedBlock: receipt.blockNumber };
  }

  async function setErc20AllowBlocked(params: {
    account: Hex;
    adapter: Hex;
    blocked: boolean;
    onConfirmed?: (confirmedBlock: bigint) => void;
  }): Promise<Erc20AllowOwnerTransactionsResult> {
    assertErc20AllowAdapter(params.adapter);
    return sendErc20AllowOwnerTransactions(
      params.account,
      [{ to: params.adapter, data: buildErc20AllowSetBlockedCalldata(params.blocked) }],
      params.onConfirmed,
    );
  }

  async function setErc20AllowCaps(params: {
    account: Hex;
    adapter: Hex;
    entries: readonly Erc20AllowCapEntry[];
    onConfirmed?: (confirmedBlock: bigint) => void;
  }): Promise<Erc20AllowOwnerTransactionsResult> {
    assertErc20AllowAdapter(params.adapter);
    if (params.entries.length === 0) throw new Error("setCaps needs at least one cap");
    assertErc20AllowCapWindows(params.entries);
    return sendErc20AllowOwnerTransactions(
      params.account,
      [{ to: params.adapter, data: buildErc20AllowSetCapsCalldata(params.entries) }],
      params.onConfirmed,
    );
  }

  /** Refuses a cap whose window is shorter than {@link ERC20_ALLOW_MIN_CAP_PERIOD_SECONDS}, which `setCaps` reverts on. */
  function assertErc20AllowCapWindows(entries: readonly Erc20AllowCapEntry[]): void {
    const shortWindow = entries.find((entry) => entry.periodSeconds < ERC20_ALLOW_MIN_CAP_PERIOD_SECONDS);
    if (shortWindow !== undefined) {
      throw new Error(
        `the cap of ${shortWindow.token} has a window of ${shortWindow.periodSeconds} seconds, under the minimum of ${ERC20_ALLOW_MIN_CAP_PERIOD_SECONDS} seconds`,
      );
    }
  }

  async function clearErc20AllowCaps(params: {
    account: Hex;
    adapter: Hex;
    tokens: readonly Hex[];
    onConfirmed?: (confirmedBlock: bigint) => void;
  }): Promise<Erc20AllowOwnerTransactionsResult> {
    assertErc20AllowAdapter(params.adapter);
    if (params.tokens.length === 0) throw new Error("clearCaps needs at least one token");
    return sendErc20AllowOwnerTransactions(
      params.account,
      [{ to: params.adapter, data: buildErc20AllowClearCapsCalldata(params.tokens) }],
      params.onConfirmed,
    );
  }

  async function approveErc20AllowTokens(params: {
    account: Hex;
    adapter: Hex;
    tokens: readonly Hex[];
    onStep?: (token: Hex) => void;
    onConfirmed?: (confirmedBlock: bigint) => void;
  }): Promise<Erc20AllowOwnerTransactionsResult> {
    assertErc20AllowAdapter(params.adapter);
    const at = await cfg.publicClient.getBlockNumber({ cacheTime: 0 });
    const allowances = await readErc20AllowAllowances({
      publicClient: cfg.publicClient,
      adapter: params.adapter,
      account: params.account,
      tokens: params.tokens,
      at,
    });
    const calls = params.tokens.flatMap((token, index) => {
      const allowance = allowances[index];
      if (isUnlimitedErc20Allowance(allowance)) return [];
      const announce = () => invokeStepCallbackSafely(params.onStep, token);
      const unlimited = {
        to: token,
        data: buildErc20ApproveCalldata(params.adapter, ERC20_ALLOW_UNLIMITED_ALLOWANCE),
        announce,
      };
      return allowance === 0n
        ? [unlimited]
        : [{ to: token, data: buildErc20ApproveCalldata(params.adapter, 0n), announce }, unlimited];
    });
    return sendErc20AllowOwnerTransactions(params.account, calls, params.onConfirmed);
  }

  async function revokeErc20Allowances(params: {
    account: Hex;
    adapter: Hex;
    onStep?: (token: Hex) => void;
    onConfirmed?: (confirmedBlock: bigint) => void;
  }): Promise<Erc20AllowOwnerTransactionsResult> {
    assertErc20AllowAdapter(params.adapter);
    const tokens = cfg.erc20s.map(({ address }) => address);
    const at = await cfg.publicClient.getBlockNumber({ cacheTime: 0 });
    const allowances = await readErc20AllowAllowances({
      publicClient: cfg.publicClient,
      adapter: params.adapter,
      account: params.account,
      tokens,
      at,
    });
    const calldata = buildErc20ApproveCalldata(params.adapter, 0n);
    return sendErc20AllowOwnerTransactions(
      params.account,
      tokens
        .filter((_, index) => allowances[index] !== 0n)
        .map((token) => ({
          to: token,
          data: calldata,
          announce: () => invokeStepCallbackSafely(params.onStep, token),
        })),
      params.onConfirmed,
    );
  }

  /**
   * Reads the facts of the subscription setup of `payer` on `token`, all at
   * one block: the uncached tip, or `floor` when the tip is below it. Each read
   * follows the retry rule of {@link readAtBlock}, so a node behind `floor`
   * cannot answer. Refuses an adapter that the registry does not list, an
   * account that the leg does not serve and a blocked owner.
   */
  async function readErc20AllowSubscriptionFacts(
    payer: Hex,
    token: Hex,
    adapter: Hex,
    floor: bigint | null,
  ): Promise<Erc20AllowSubscriptionChainFacts & { block: bigint }> {
    const deadline = Date.now() + READ_AFTER_WRITE_DEADLINE_MS;
    const at: BlockReadOptions = { block: await resolveReadBlock(cfg.publicClient, floor, { deadline }), deadline };
    const [accountClass, delegation, commitment] = await Promise.all([
      classifyErc20AllowAccountAtBlock({
        publicClient: cfg.publicClient,
        registry: cfg.addresses.anafiRegistry,
        configured: cfg.delegationAdapters,
        account: payer,
        at,
      }),
      readErc20AllowDelegationAtBlock({ publicClient: cfg.publicClient, adapter, account: payer, tokens: [token], at }),
      readDslCommitmentAtBlock(payer, at),
    ]);
    // The adapter is the configured row, so the classifier's registry read is its live check.
    assertErc20AllowAccountServed(accountClass, adapter, payer);
    if (delegation.blocked) throw new Erc20AllowNotLiveError({ kind: "blocked" });
    const [{ allowance, cap }] = delegation.tokens;
    return { allowance, cap, commitment, block: at.block };
  }

  /**
   * Refuses a subscription plan that the setup cannot carry out for `payer`:
   * an adapter that is not this chain's `erc20_allow` row, a staged document
   * of another account, a cap on another token than the plan's token, a cap
   * window under {@link ERC20_ALLOW_MIN_CAP_PERIOD_SECONDS}, and a staged
   * document that pulls another token.
   */
  function assertErc20AllowSubscriptionPlan(payer: Hex, plan: Erc20AllowSubscriptionPlan): void {
    const { staged } = plan;
    assertErc20AllowAdapter(staged.adapter);
    if (!sameAddress(staged.account, payer))
      throw new Error(`the staged document belongs to ${staged.account}, not to the payer ${payer}`);
    if (!sameAddress(plan.cap.token, plan.token))
      throw new Error(`the cap of a subscription must be on its payment token ${plan.token}, not on ${plan.cap.token}`);
    assertErc20AllowCapWindows([plan.cap]);
    const otherToken = staged.tokens.find(({ address }) => !sameAddress(address, plan.token));
    if (otherToken !== undefined) {
      throw new Error(
        `the staged document pulls ${otherToken.symbol} (${otherToken.address}), which the setup does not approve`,
      );
    }
  }

  /**
   * The last check before a request that holds the commit of `staged`:
   * `attestation_lapsed` once no more than
   * {@link ERC20_ALLOW_SUBSCRIPTION_ATTESTATION_MARGIN_SECONDS} remain to its
   * deadline, else `null`.
   */
  function readAttestationLapsedRefusal(staged: StagedErc20AllowDsl): { kind: "attestation_lapsed" } | null {
    return hasStagedAttestationLapsed(
      staged.attestationValidUntilUnixSeconds,
      ERC20_ALLOW_SUBSCRIPTION_ATTESTATION_MARGIN_SECONDS,
    )
      ? { kind: "attestation_lapsed" }
      : null;
  }

  async function setUpErc20AllowSubscription(
    params: SetUpErc20AllowSubscriptionParams,
  ): Promise<Erc20AllowSubscriptionOutcome> {
    // The checks and each request read this copy, and no callback gets it: a later change to the caller's
    // object reaches neither.
    const { payer, lowestPaymentBlock } = params;
    let paymentConfirmed = params.paymentConfirmed;
    const plan = deepCopyPlainValue(params.plan);
    const { staged } = plan;
    assertErc20AllowSubscriptionPlan(payer, plan);
    // The caller supplies the staged document, and the adapter can stop running swaps after its stage.
    await readAcceptedErc20AllowDocumentTokens({ kind: "staged", staged });
    assertWalletReportsIdentity(cfg.walletClient);
    let lastReceiptBlock: bigint | null = null;
    // Each step that this setup sent and whose receipt succeeded, with its hash. A step here that a later read
    // still lists did not hold on chain, and the setup ends rather than ask for it again.
    const sentStepTxHashes = new Map<Exclude<Erc20AllowSubscriptionStep, "payment">, Hex>();
    let stepAwaitingRead: Erc20AllowSubscriptionConfirmedStep | null = null;
    for (;;) {
      const facts = await readErc20AllowSubscriptionFacts(payer, plan.token, staged.adapter, lastReceiptBlock);
      if (facts.commitment !== null && !isExpectedErc20AllowSubscriptionCommitment(plan, facts.commitment.hash))
        return { kind: "unexpected_commitment", commitment: facts.commitment };
      const calls = buildErc20AllowSubscriptionCalls({
        plan,
        dslRegistry: cfg.addresses.dslRegistry,
        paymentConfirmed,
        chain: facts,
      });
      for (const { step } of calls) {
        if (step === "payment") continue;
        const txHash = sentStepTxHashes.get(step);
        if (txHash !== undefined) return { kind: "step_without_effect", step, txHash };
      }
      if (stepAwaitingRead !== null) {
        invokeStepConfirmedCallbackSafely(params.onStepConfirmed, stepAwaitingRead);
        stepAwaitingRead = null;
      }
      const next = calls[0];
      if (next === undefined) return { kind: "completed", block: facts.block };
      const { step } = next;
      const request = await runOwnerWalletRequest({
        owner: payer,
        signal: params.signal,
        // Each wait for a prompt, a receipt or a wallet read can take minutes, so the deadline of the
        // attestation is the last check before the commit request.
        lastCheckBeforeRequest: step === "commit" ? () => readAttestationLapsedRefusal(staged) : undefined,
        onRequested: () => params.onRequested?.(step),
        ask: () =>
          sendOwnerTransactionAndAwaitReceipt(
            payer,
            next.to,
            next.data,
            (txHash) => params.onSubmitted?.(step, txHash),
            params.signal,
          ),
      });
      if (request.kind === "stopped_before_request")
        return { kind: "stopped_before_request", step, reason: request.reason };
      if (request.kind === "attestation_lapsed") return request;
      const mined = request.answer;
      if (step === "payment") {
        const payment = readErc20PaymentOutcome(
          mined,
          { token: plan.token, from: payer, to: plan.payee, amount: plan.amount },
          lowestPaymentBlock,
        );
        if (payment.kind === "receipt_below_lowest_block")
          return { kind: "payment_receipt_below_lowest_block", txHash: payment.txHash };
        if (payment.kind !== "paid") return { kind: "payment_not_made", reason: payment.kind, txHash: payment.txHash };
        paymentConfirmed = true;
        lastReceiptBlock = payment.blockNumber;
        invokeStepConfirmedCallbackSafely(params.onStepConfirmed, {
          step,
          txHash: payment.txHash,
          blockNumber: payment.blockNumber,
        });
        continue;
      }
      const { submittedTxHash } = mined;
      const receipt = readTransactionOutcomeReceipt(mined.rawReceipt, submittedTxHash);
      if (receipt.status !== "success") return { kind: "step_reverted", step, txHash: submittedTxHash };
      sentStepTxHashes.set(step, submittedTxHash);
      lastReceiptBlock = receipt.blockNumber;
      stepAwaitingRead = { step, txHash: submittedTxHash, blockNumber: receipt.blockNumber };
    }
  }

  /** The payment of `plan` from `payer`, as its `Transfer` event names it. */
  function subscriptionPaymentTransfer(payer: Hex, plan: Erc20AllowSubscriptionPlan): Erc20PaymentTransfer {
    return { token: plan.token, from: payer, to: plan.payee, amount: plan.amount };
  }

  /**
   * Asks the wallet for the batch of `calls` from `payer` under `batchId`.
   * Answers `accepted` with the identifier that the wallet answered, or
   * `batchId` when its answer names none; `refused` for an error whose code
   * proves a refusal before acceptance ({@link BATCH_REFUSAL_CODES}); and
   * `unclear` for each other error, which can hide an accepted batch. It
   * rethrows a rejection by the payer and `OwnerRequestCancelledError`.
   */
  async function askWalletForBatch(
    sendCalls: NonNullable<AnafiWalletClient["sendCalls"]>,
    payer: Hex,
    calls: readonly Erc20AllowSubscriptionCall[],
    batchId: string,
    signal: AbortSignal | undefined,
  ): Promise<{ kind: "accepted"; batchId: string } | { kind: "refused"; code: number } | { kind: "unclear" }> {
    const args = {
      account: payer,
      calls: calls.map(({ to, data }) => ({ to, data })),
      id: batchId,
      forceAtomic: true as const,
    };
    try {
      const answer = await (signal === undefined ? sendCalls(args) : sendCalls(args, { signal }));
      const answeredId = typeof answer === "object" && answer !== null && "id" in answer ? answer.id : undefined;
      return { kind: "accepted", batchId: typeof answeredId === "string" && answeredId !== "" ? answeredId : batchId };
    } catch (error) {
      if (error instanceof OwnerRequestCancelledError) throw error;
      const code = readWalletErrorCode(error);
      if (code === USER_REJECTED_REQUEST_CODE) throw error;
      if (code !== null && BATCH_REFUSAL_CODES.has(code)) return { kind: "refused", code };
      return { kind: "unclear" };
    }
  }

  /**
   * Reads the calls status of `batchId` one time and classifies it. A failed
   * read, no `getCallsStatus`, and a read that does not answer by `deadline`
   * (a status that cannot be read) are `unknown`. A read that the wallet
   * refuses with {@link UNKNOWN_BATCH_ID_CODE} is `unknown_to_wallet`.
   */
  async function readBatchStatusClass(
    batchId: string,
    transfer: Erc20PaymentTransfer | null,
    deadline: number,
  ): Promise<Erc20AllowSubscriptionBatchStatusClass> {
    const wallet = cfg.walletClient;
    if (wallet.getCallsStatus === undefined) return { kind: "unknown" };
    try {
      const settled = await settleWithinBounds(wallet.getCallsStatus({ id: batchId }), { deadline });
      return settled.inTime ? classifyErc20AllowSubscriptionBatchStatus(settled.value, transfer) : { kind: "unknown" };
    } catch (error) {
      return readWalletErrorCode(error) === UNKNOWN_BATCH_ID_CODE ? { kind: "unknown_to_wallet" } : { kind: "unknown" };
    }
  }

  /**
   * Reads the class of `batchId` every {@link BATCH_STATUS_POLL_INTERVAL_MS}
   * while it is `pending`, for at most {@link BATCH_STATUS_WAIT_MS}: a read
   * still open at that bound is `unknown`, and a batch that is pending when
   * no later read can start before the bound is `pending`.
   */
  async function waitForBatchStatusClass(
    batchId: string,
    transfer: Erc20PaymentTransfer | null,
  ): Promise<Erc20AllowSubscriptionBatchStatusClass> {
    const deadline = Date.now() + BATCH_STATUS_WAIT_MS;
    for (;;) {
      const statusClass = await readBatchStatusClass(batchId, transfer, deadline);
      if (statusClass.kind !== "pending" || Date.now() + BATCH_STATUS_POLL_INTERVAL_MS >= deadline) return statusClass;
      await new Promise((resolve) => setTimeout(resolve, BATCH_STATUS_POLL_INTERVAL_MS));
    }
  }

  /**
   * Reads the receipt of `txHash`, which the status of a batch names as the
   * proof of the payment `transfer`, through this client's own public client,
   * independent of the wallet. Answers `proven` with the mined transaction and
   * its block when a successful receipt in a block at or above
   * `lowestPaymentBlock` holds the `Transfer` event of `transfer`
   * ({@link readErc20PaymentReceiptVerdict}), `pending` when the node knows
   * no receipt of `txHash` yet, and `unknown` for each other receipt. A
   * failed read, a malformed receipt and a public client with no
   * `getTransactionReceipt` reject.
   */
  async function readBatchPaymentProofOnNode(
    txHash: Hex,
    transfer: Erc20PaymentTransfer,
    lowestPaymentBlock: bigint,
  ): Promise<{ kind: "proven"; txHash: Hex; blockNumber: bigint } | { kind: "pending" } | { kind: "unknown" }> {
    const { publicClient } = cfg;
    if (publicClient.getTransactionReceipt === undefined)
      throw new Error("this public client cannot read receipts, which the proof of a batch payment needs");
    let rawReceipt: unknown;
    try {
      rawReceipt = await publicClient.getTransactionReceipt({ hash: txHash });
    } catch (error) {
      if (hasErrorNamed(error, "TransactionReceiptNotFoundError")) return { kind: "pending" };
      throw error;
    }
    const verdict = readErc20PaymentReceiptVerdict(rawReceipt, txHash, transfer, lowestPaymentBlock);
    return verdict.kind === "paid"
      ? { kind: "proven", txHash: verdict.txHash, blockNumber: verdict.blockNumber }
      : { kind: "unknown" };
  }

  /**
   * Turns the class of the batch `batchId` into its result. A payment that
   * the status of the wallet claims counts only when the node's own receipt
   * proves it ({@link readBatchPaymentProofOnNode}) in a block at or above
   * `lowestPaymentBlock`; else the result is `pending` or `unknown`. With the
   * proof of the payment, or a final batch with no payment, it reads the
   * facts of the payer at or above the last receipt of the batch and lists
   * the steps that are still absent, the payment counted as confirmed. It
   * never rejects for a failed node read: a failed receipt read answers
   * `unknown`, and a failed read of the facts answers `setup_state_unread`
   * after the proof and `unknown` with no payment.
   */
  async function settleErc20AllowSubscriptionBatch(
    payer: Hex,
    plan: Erc20AllowSubscriptionPlan,
    batchId: string,
    statusClass: Erc20AllowSubscriptionBatchStatusClass,
    lowestPaymentBlock: bigint,
  ): Promise<Erc20AllowSubscriptionBatchResult> {
    if (
      statusClass.kind === "pending" ||
      statusClass.kind === "nothing_landed" ||
      statusClass.kind === "unknown" ||
      statusClass.kind === "unknown_to_wallet"
    )
      return { kind: statusClass.kind, batchId };
    let payment: Erc20AllowSubscriptionConfirmedStep | null = null;
    let minReadBlock = statusClass.lastReceiptBlock;
    if (statusClass.kind === "payment_proven") {
      const proof = await readBatchPaymentProofOnNode(
        statusClass.txHash,
        subscriptionPaymentTransfer(payer, plan),
        lowestPaymentBlock,
      ).catch((error: unknown) => {
        console.warn("the receipt of a batch payment could not be read", error);
        return null;
      });
      if (proof === null) return { kind: "unknown", batchId };
      if (proof.kind !== "proven") return { kind: proof.kind, batchId };
      payment = { step: "payment", txHash: proof.txHash, blockNumber: proof.blockNumber };
      if (minReadBlock === null || proof.blockNumber > minReadBlock) minReadBlock = proof.blockNumber;
    }
    let facts: Erc20AllowSubscriptionChainFacts & { block: bigint };
    try {
      facts = await readErc20AllowSubscriptionFacts(payer, plan.token, plan.staged.adapter, minReadBlock);
    } catch (error) {
      if (payment === null) {
        console.warn("the setup state after a final batch with no payment could not be read", error);
        return { kind: "unknown", batchId };
      }
      console.warn("the setup state after a proven batch payment could not be read", error);
      return { kind: "setup_state_unread", payment };
    }
    if (facts.commitment !== null && !isExpectedErc20AllowSubscriptionCommitment(plan, facts.commitment.hash))
      return { kind: "unexpected_commitment", commitment: facts.commitment, payment };
    const absentSteps = buildErc20AllowSubscriptionCalls({
      plan,
      dslRegistry: cfg.addresses.dslRegistry,
      paymentConfirmed: true,
      chain: facts,
    }).flatMap(({ step }) => (step === "payment" ? [] : [step]));
    return absentSteps.length === 0
      ? { kind: "completed", block: facts.block, payment }
      : { kind: "steps_absent", block: facts.block, payment, absentSteps };
  }

  async function setUpErc20AllowSubscriptionInBatch(
    params: SetUpErc20AllowSubscriptionInBatchParams,
  ): Promise<Erc20AllowSubscriptionBatchOutcome> {
    // The checks and each request read this copy, and no callback gets it: a later change to the caller's
    // object reaches neither.
    const { payer, paymentConfirmed, lowestPaymentBlock } = params;
    const plan = deepCopyPlainValue(params.plan);
    assertErc20AllowSubscriptionPlan(payer, plan);
    // The caller supplies the staged document, and the adapter can stop running swaps after its stage.
    await readAcceptedErc20AllowDocumentTokens({ kind: "staged", staged: plan.staged });
    const wallet = cfg.walletClient;
    assertWalletReportsIdentity(wallet);
    if (wallet.sendCalls === undefined || wallet.getCallsStatus === undefined)
      return { kind: "batch_refused", code: null };
    const sendCalls = wallet.sendCalls.bind(wallet);
    const facts = await readErc20AllowSubscriptionFacts(payer, plan.token, plan.staged.adapter, null);
    if (facts.commitment !== null && !isExpectedErc20AllowSubscriptionCommitment(plan, facts.commitment.hash))
      return { kind: "unexpected_commitment", commitment: facts.commitment, payment: null };
    const calls = buildErc20AllowSubscriptionCalls({
      plan,
      dslRegistry: cfg.addresses.dslRegistry,
      paymentConfirmed,
      chain: facts,
    });
    if (calls.length === 0) return { kind: "completed", block: facts.block, payment: null };
    const batchId = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    const request = await runOwnerWalletRequest({
      owner: payer,
      signal: params.signal,
      // The prompt of a batch can wait for minutes, so the deadline of the attestation is the last check.
      lastCheckBeforeRequest: calls.some(({ step }) => step === "commit")
        ? () => readAttestationLapsedRefusal(plan.staged)
        : undefined,
      onRequested: () => params.onRequested?.(batchId),
      ask: () => askWalletForBatch(sendCalls, payer, calls, batchId, params.signal),
    });
    if (request.kind === "stopped_before_request" || request.kind === "attestation_lapsed") return request;
    const sent = request.answer;
    if (sent.kind === "refused") return { kind: "batch_refused", code: sent.code };
    const transfer = calls.some(({ step }) => step === "payment") ? subscriptionPaymentTransfer(payer, plan) : null;
    // After an unclear failure the batch can still be accepted under the requested identifier.
    const statusId = sent.kind === "accepted" ? sent.batchId : batchId;
    if (sent.kind === "accepted") invokeSubmittedCallbackSafely(params.onSubmitted, statusId);
    const statusClass = await waitForBatchStatusClass(statusId, transfer);
    return settleErc20AllowSubscriptionBatch(payer, plan, statusId, statusClass, lowestPaymentBlock);
  }

  async function readErc20AllowSubscriptionBatchResult(
    params: ReadErc20AllowSubscriptionBatchResultParams,
  ): Promise<Erc20AllowSubscriptionBatchResult> {
    // The checks and each read take this copy: a later change to the caller's object reaches neither.
    const { payer, batchId, batchHoldsPayment, lowestPaymentBlock } = params;
    const plan = deepCopyPlainValue(params.plan);
    assertErc20AllowSubscriptionPlan(payer, plan);
    const transfer = batchHoldsPayment ? subscriptionPaymentTransfer(payer, plan) : null;
    const statusClass = await readBatchStatusClass(batchId, transfer, Date.now() + BATCH_STATUS_READ_TIMEOUT_MS);
    return settleErc20AllowSubscriptionBatch(payer, plan, batchId, statusClass, lowestPaymentBlock);
  }

  async function readWalletAtomicBatchSupport(account: Hex): Promise<boolean> {
    const wallet = cfg.walletClient;
    if (wallet.getCapabilities === undefined) return false;
    // A capability that cannot be read leaves the step transport, which needs no capability.
    let capabilities: unknown;
    try {
      capabilities = await wallet.getCapabilities({ account, chainId: cfg.chainId });
    } catch {
      return false;
    }
    const atomic =
      typeof capabilities === "object" && capabilities !== null && "atomic" in capabilities
        ? capabilities.atomic
        : undefined;
    const status = typeof atomic === "object" && atomic !== null && "status" in atomic ? atomic.status : undefined;
    return status === "supported" || status === "ready";
  }

  async function readErc20PaymentTransactionState(
    params: ReadErc20PaymentTransactionStateParams,
  ): Promise<Erc20PaymentTransactionState> {
    const { publicClient } = cfg;
    if (publicClient.getTransactionReceipt === undefined || publicClient.getTransaction === undefined)
      throw new Error("this public client cannot read transactions and receipts, which a stored payment needs");
    let rawReceipt: unknown;
    try {
      rawReceipt = await publicClient.getTransactionReceipt({ hash: params.txHash });
    } catch (receiptError) {
      if (!hasErrorNamed(receiptError, "TransactionReceiptNotFoundError")) throw receiptError;
      try {
        await publicClient.getTransaction({ hash: params.txHash });
        return { kind: "pending" };
      } catch (transactionError) {
        if (hasErrorNamed(transactionError, "TransactionNotFoundError")) return { kind: "not_found" };
        throw transactionError;
      }
    }
    return readErc20PaymentReceiptVerdict(
      rawReceipt,
      params.txHash,
      { token: params.token, from: params.payer, to: params.payee, amount: params.amount },
      params.lowestPaymentBlock,
    );
  }

  async function scanErc20PaymentTransfers(params: ScanErc20PaymentTransfersParams): Promise<Erc20PaymentTransferScan> {
    const { publicClient } = cfg;
    if (publicClient.getLogs === undefined)
      throw new Error("this public client cannot read logs, which a scan for a payment needs");
    const tip = await publicClient.getBlockNumber({ cacheTime: 0 });
    if (params.fromBlock > tip) return { transfers: [], toBlock: tip, reachedTip: true };
    const lastAllowedBlock = params.fromBlock + ERC20_PAYMENT_TRANSFER_SCAN_MAX_BLOCKS - 1n;
    const toBlock = tip < lastAllowedBlock ? tip : lastAllowedBlock;
    const logs = await publicClient.getLogs({
      address: params.token,
      event: ERC20_TRANSFER_EVENT_ABI,
      args: { from: params.payer, to: params.payee },
      fromBlock: params.fromBlock,
      toBlock,
    });
    const transfer = { token: params.token, from: params.payer, to: params.payee, amount: params.amount };
    const transfers = logs
      .map((log, index) => readScannedLog(log, `Transfer scan log ${index}`))
      .filter((scanned) => !scanned.removed && logsHoldErc20Transfer([scanned.log], transfer))
      .map(({ txHash, blockNumber, logIndex }) => ({ txHash, blockNumber, logIndex }))
      .sort((left, right) =>
        left.blockNumber === right.blockNumber
          ? left.logIndex - right.logIndex
          : left.blockNumber < right.blockNumber
            ? -1
            : 1,
      );
    return { transfers, toBlock, reachedTip: toBlock === tip };
  }

  return {
    readEngineEncKey,
    predictSafe,
    resolveReadBlock: (floor, bounds) => resolveReadBlock(cfg.publicClient, floor, bounds),
    isWalletDeployed,
    readLiveDelegationAdapters,
    readAccountAdapter,
    classifyErc20AllowAccount,
    readErc20AllowDelegation,
    readErc20AllowSwapSupport,
    readDslCommitment,
    readDslCommitmentAtBlock,
    readEngineSyncedHeight,
    recover,
    skipRedemption,
    requestNotificationEmailCode,
    verifyNotificationEmailCode,
    sendPayReceiptEmail,
    provisionPredictedSafe,
    getActivity: (aa) => getActivity(cfg.backendUrl, aa, fetchImpl),
    fetchFeeTerms: () => fetchFeeTerms(cfg.backendUrl, fetchImpl),
    fetchWalletSponsorship: (aa) => fetchWalletSponsorship(cfg.backendUrl, aa, fetchImpl),
    testingRoutesEnabled: () => fetchTestingRoutesEnabled(cfg.backendUrl, fetchImpl),
    setTestingSponsorship: (aa, sponsored) => setTestingSponsorship(cfg.backendUrl, aa, sponsored, fetchImpl),
    discoverAccounts: (eoa) => fetchAccountSuggestions(cfg.backendUrl, eoa, fetchImpl),
    readSafeModuleEnabled,
    enableSafeModule,
    disableSafeModule,
    executeSafeOwnerCalls,
    stageDsl,
    commitStagedDsl,
    armSafe: async ({ onStep, onSigned, ...params }) =>
      commitStagedDsl({ staged: await stageDsl({ ...params, write: "arm" }), onStep, onSigned }),
    commitDslFromSafe: async ({ onStep, onSigned, ...params }) =>
      commitStagedDsl({ staged: await stageDsl({ ...params, write: "update" }), onStep, onSigned }),
    stageErc20AllowDsl,
    commitStagedErc20AllowDsl,
    setErc20AllowBlocked,
    setErc20AllowCaps,
    clearErc20AllowCaps,
    approveErc20AllowTokens,
    revokeErc20Allowances,
    sendErc20Payment,
    setUpErc20AllowSubscription,
    setUpErc20AllowSubscriptionInBatch,
    readErc20AllowSubscriptionBatchResult,
    readWalletAtomicBatchSupport,
    readErc20PaymentTransactionState,
    scanErc20PaymentTransfers,
  };
}
