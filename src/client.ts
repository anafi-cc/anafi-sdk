import { bytesToHex, getAbiItem, hexToBytes, isAddress, isHex, zeroAddress, type AbiEvent } from "viem";
import {
  ANAFI_DF_ADAPTER_ABI,
  ANAFI_DSL_REGISTRY_ABI,
  ANAFI_REGISTRY_ABI,
  DELEGATION_MANAGER_ABI,
  EIP712_DOMAIN_ABI,
  ENTRY_POINT_ABI,
  SAFE_ABI,
  SAFE_PROXY_FACTORY_ABI,
} from "./abi";
import {
  accountMatchesSafeAdapter,
  readClassifiedAccountAdapter,
  readLiveConfiguredAdapters,
  type AdapterPublicClient,
  type DelegationAdapters,
} from "./adapters";
import { discoverAccounts as fetchAccountSuggestions, type AccountKind, type DiscoverAccountsResponse } from "./accounts";
import { getActivity, type ActivityItem } from "./activity";
import { CONFIDENTIAL_CALL_REQUEST_INFO, openResponse, sealRequest, type ResponseSecret, type SealedResponse } from "./channel";
import { assertBytes32Hex, dslCommitment, dslStagePayload } from "./dsl";
import { buildDelegation, delegationGrantHash, delegationTypedData, type DelegationDomain, type DelegationWire } from "./grant";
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
import { renderSiweMessage } from "./siwe";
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
  execTransactionCalldata,
  predictSafeAddress,
  previousSafeModule,
  safeTxTypedData,
  SAFE_MODULE_LIST_SENTINEL,
  type SafeTransaction,
} from "./safe";
import { dslSealInfo, type SealedEnvelope } from "./seal";
import { NETWORK_CHAIN_IDS, NETWORKS, type Hex, type Network } from "./types";
import {
  activateGrantOp,
  assertSponsoredUnchanged,
  commitOp,
  erc20TransferCalldata,
  revokeOp,
  sendOp,
  switchGrantOp,
  USER_OP_FEE_CAPS,
  userOpTypedData,
  type UserOpV07,
  type WalletDomain,
} from "./userop";

/** Framework contract addresses used independently of delegation adapters. */
export interface AnafiClientAddresses {
  anafiRegistry: Hex;
  dslRegistry: Hex;
  entryPoint: Hex;
  paymaster: Hex;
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
  getLogs(args: {
    address: Hex;
    event: AbiEvent;
    args?: Record<string, unknown>;
    fromBlock?: bigint;
    toBlock?: bigint | "latest";
  }): Promise<unknown[]>;
}

/** Wallet signatures used by on-chain writes and SIWE sign-ins. */
export interface AnafiWalletClient {
  signTypedData(data: unknown): Promise<Hex>;
  signMessage(args: { account: Hex; message: string }): Promise<Hex>;
}

/** Complete chain and transport configuration for one SDK client. */
export interface AnafiClientConfig {
  backendUrl: string;
  chainId: number;
  network: Network;
  /** The page authority every SIWE prompt binds to; defaults to window.location.host. */
  siweDomain?: string;
  addresses: AnafiClientAddresses;
  delegationAdapters: DelegationAdapters;
  publicClient: AnafiPublicClient;
  walletClient: AnafiWalletClient;
  fetchImpl?: typeof fetch;
}

/** Result of explicitly requesting a 1-of-1 Safe from wallet provisioning. */
export interface ProvisionWalletResult {
  aa: Hex;
  accountKind: AccountKind;
  kind: "deployed" | "already_deployed";
  txHash?: Hex;
}

/** The single wallet-signature step in a sponsored DF UserOp flow. */
export type CommitStep = "userop";
/** The signature steps in a DF grant activation flow. */
export type ActivateStep = "grant" | "userop";

/** Parameters for adapter-bound DF DSL commits. */
export interface CommitDslParams {
  aa: Hex;
  adapter: Hex;
  yaml: string;
  salt: Hex;
  onStep?: (step: CommitStep) => void;
}

/** Parameters for creating or replacing an empty-caveat DF grant. */
export interface ActivateGrantParams {
  aa: Hex;
  adapter: Hex;
  salt: bigint;
  predecessor?: DelegationWire;
  onStep?: (step: ActivateStep) => void;
}

/** Parameters for revoking a previously recovered DF grant. */
export interface RevokeGrantParams {
  aa: Hex;
  delegation: DelegationWire;
}

/** Parameters for a backend-sponsored transfer from a supported DF account. */
export interface SendParams {
  aa: Hex;
  recipient: Hex;
  amount: bigint;
  token?: Hex;
}

/** Result of a DSL commit, including the actual inner execution outcome. */
export interface DslCommitSubmitResult {
  txHash: Hex;
  kind: "committed" | "inner_reverted";
  revertReason?: Hex;
  warnings: string[];
}

/** Result of activating or replacing a DF grant. */
export interface GrantActivationSubmitResult {
  txHash: Hex;
  outcome: "activated" | "inner_reverted";
  delegationGrantHash?: Hex;
  revertReason?: Hex;
}

/** Result of revoking a DF grant. */
export interface GrantRevocationSubmitResult {
  txHash: Hex;
  kind: "revoked" | "inner_reverted";
  delegationGrantHash?: Hex;
  revertReason?: Hex;
}

/** Result of a standalone sponsored transfer. */
export interface SendSubmitResult {
  txHash: Hex;
  kind: "sent" | "inner_reverted";
  revertReason?: Hex;
}

/** The on-chain DSL commitment and per-account version. */
export interface OnChainDsl {
  hash: Hex;
  version: number;
}

/** Backend relay result for an owner-authorized Safe execution. */
export interface SponsoredSafeExecResult {
  txHash: Hex;
  success: boolean;
}

/** Public SDK operations for adapter-bound accounts. */
export interface AnafiClient {
  readEngineEncKey(): Promise<Uint8Array>;
  predictSafe(eoa: Hex): Promise<Hex>;
  isWalletDeployed(aa: Hex): Promise<boolean>;
  readLiveDelegationAdapters(): Promise<DelegationAdapters>;
  readAccountAdapter(aa: Hex, kind: AccountKind): Promise<Hex | null>;
  readDslCommitment(aa: Hex): Promise<OnChainDsl | null>;
  recover(params: { aa: Hex; eoa: Hex }): Promise<RecoveredUserState>;
  /** Requests a one-time code for the canonical form of `email`. */
  requestNotificationEmailCode(params: { aa: Hex; adapter: Hex; email: string; eoa: Hex }): Promise<NotificationEmailCodeRequestReply>;
  /** Proves possession of the code token and emailed six-digit code. */
  verifyNotificationEmailCode(params: { aa: Hex; codeToken: string; code: string }): Promise<NotificationEmailCodeVerifyReply>;
  readActiveGrant(aa: Hex, adapter: Hex): Promise<DelegationWire | null>;
  provisionWallet(eoa: Hex): Promise<ProvisionWalletResult>;
  /** Provisions the connected owner's predicted 1-of-1 Safe and verifies the returned identity. */
  provisionPredictedSafe(params: { safe: Hex; eoa: Hex }): Promise<ProvisionWalletResult>;
  commitDsl(params: CommitDslParams): Promise<DslCommitSubmitResult>;
  activateGrant(params: ActivateGrantParams): Promise<{ delegation: DelegationWire; result: GrantActivationSubmitResult }>;
  revokeGrant(params: RevokeGrantParams): Promise<GrantRevocationSubmitResult>;
  send(params: SendParams): Promise<SendSubmitResult>;
  getActivity(aa: Hex): Promise<ActivityItem[]>;
  discoverAccounts(eoa: Hex): Promise<DiscoverAccountsResponse>;
  readSafeModuleEnabled(safe: Hex, adapter: Hex): Promise<boolean>;
  enableSafeModule(params: { safe: Hex; adapter: Hex }): Promise<SponsoredSafeExecResult>;
  disableSafeModule(params: { safe: Hex; adapter: Hex }): Promise<SponsoredSafeExecResult>;
  armSafe(params: {
    safe: Hex;
    eoa: Hex;
    adapter: Hex;
    yaml: string;
    salt: Hex;
    onStep?: (step: "safe") => void;
  }): Promise<DslCommitSubmitResult>;
  commitDslFromSafe(params: {
    safe: Hex;
    adapter: Hex;
    yaml: string;
    salt: Hex;
    onStep?: (step: "safe") => void;
  }): Promise<DslCommitSubmitResult>;
}

type Eip712DomainResult = readonly [Hex, string, string, bigint, Hex, Hex, readonly bigint[]];
type StagedDsl = {
  adapter: Hex;
  commitment: Hex;
  engineSig: Hex;
  dslVersion: number;
  attestationValidUntil: number;
  sealedWarnings?: SealedResponse;
};

const REASONABLE_ATTESTATION_WINDOW_SECS = 3600;
const REQUEST_TIMEOUT_MS = 180_000;
/**
 * How long an email-code sign-in's `Expiration Time` lies after its `Issued At`: the engine's
 * replay guard accepts a sign-in for `anafi_common::REQUEST_TTL_SECS` (300 s) after
 * `Issued At`, so a later expiry would promise a window the engine refuses anyway.
 */
const SIWE_REQUEST_TTL_MS = 300_000;
const SAFE_MODULE_PAGE_SIZE = 50n;
const SAFE_MODULE_PAGE_LIMIT = 20;
const ZERO_BYTES32 = `0x${"00".repeat(32)}` as Hex;

function sameAddress(left: Hex, right: Hex): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function responseHex(value: unknown, label: string): Hex {
  if (typeof value !== "string" || !isHex(value)) throw new Error(`${label}: expected 0x-prefixed hex`);
  return value;
}

function isByteArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255);
}

function responseSealed(value: unknown, label: string): SealedResponse {
  const body = responseRecord(value, label);
  if (!isByteArray(body.nonce) || !isByteArray(body.ct)) throw new Error(`${label}: invalid sealed response`);
  return { nonce: body.nonce, ct: body.ct };
}

function stagedDslResponse(value: unknown): StagedDsl {
  const body = responseRecord(value, "stageDsl");
  if (typeof body.adapter !== "string" || !isAddress(body.adapter, { strict: false })) {
    throw new Error(`stageDsl: invalid adapter ${JSON.stringify(body.adapter)}`);
  }
  const adapter = body.adapter as Hex;
  const commitment = responseHex(body.commitment, "stageDsl.commitment");
  assertBytes32Hex(commitment, "stageDsl.commitment");
  const engineSig = responseHex(body.engineSig, "stageDsl.engineSig");
  if (!Number.isSafeInteger(body.dslVersion) || Number(body.dslVersion) < 0) throw new Error("stageDsl: invalid dslVersion");
  if (!Number.isSafeInteger(body.attestationValidUntil) || Number(body.attestationValidUntil) < 0) {
    throw new Error("stageDsl: invalid attestationValidUntil");
  }
  return {
    adapter,
    commitment,
    engineSig,
    dslVersion: Number(body.dslVersion),
    attestationValidUntil: Number(body.attestationValidUntil),
    ...(body.sealedWarnings === undefined ? {} : { sealedWarnings: responseSealed(body.sealedWarnings, "stageDsl.sealedWarnings") }),
  };
}

function provisionWalletResponse(value: unknown): ProvisionWalletResult {
  const body = responseRecord(value, "provisionWallet");
  if (typeof body.aa !== "string" || !isAddress(body.aa, { strict: false })) throw new Error("provisionWallet: invalid account address");
  if (body.accountKind !== "df" && body.accountKind !== "safe_module") throw new Error("provisionWallet: invalid account kind");
  if (body.kind !== "deployed" && body.kind !== "already_deployed") throw new Error("provisionWallet: invalid outcome");
  const account = body.aa as Hex;
  const txHash = body.txHash === undefined ? undefined : responseHex(body.txHash, "provisionWallet.txHash");
  return { aa: account, accountKind: body.accountKind, kind: body.kind, ...(txHash === undefined ? {} : { txHash }) };
}

function sponsoredSafeExecResponse(value: unknown): SponsoredSafeExecResult {
  const body = responseRecord(value, "safe.sponsor_exec");
  if (typeof body.success !== "boolean") throw new Error("safe.sponsor_exec: invalid success flag");
  return { txHash: responseHex(body.txHash, "safe.sponsor_exec.txHash"), success: body.success };
}

function safeOnStep<Step>(onStep: ((step: Step) => void) | undefined, step: Step): void {
  if (!onStep) return;
  try {
    onStep(step);
  } catch (error) {
    console.warn(`onStep(${String(step)}) threw; continuing the flow`, error);
  }
}

function assertNetworkMatchesChainId(network: Network, chainId: number): void {
  if (!(NETWORKS as readonly string[]).includes(network)) {
    throw new Error(`network must be one of ${NETWORKS.join(", ")}, got ${JSON.stringify(network)}`);
  }
  const expected = NETWORK_CHAIN_IDS[network];
  if (expected !== chainId) throw new Error(`network ${network} is chain ${expected}, not the configured chainId ${chainId}`);
}

/** Constructs an adapter-aware Anafi client bound to one chain. */
export function createAnafiClient(cfg: AnafiClientConfig): AnafiClient {
  assertNetworkMatchesChainId(cfg.network, cfg.chainId);
  const fetchImpl = cfg.fetchImpl ?? fetch;
  // This chain's fee fields, chosen here because they are inside what the
  // user signs: every op below carries them, and none asks the backend.
  const feeCaps = USER_OP_FEE_CAPS[cfg.network];

  async function postJson(path: string, body: unknown, responseSecret?: ResponseSecret): Promise<unknown> {
    const url = `${cfg.backendUrl}${path}`;
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const text = await response.text();
      if (responseSecret) {
        try {
          const decoded: unknown = JSON.parse(text);
          const parsed = responseRecord(decoded, `POST ${url} error`);
          if (parsed.error === "invalid_dsl" && parsed.sealed_error !== undefined) {
            const opened = await openResponse(responseSecret, responseSealed(parsed.sealed_error, `POST ${url} sealed_error`));
            const openedBody: unknown = JSON.parse(new TextDecoder().decode(opened));
            const refusal = responseRecord(openedBody, `POST ${url} opened error`);
            const message = refusal.message;
            if (typeof message === "string" && message.length > 0) {
              if (refusal.reason === "notification_email_not_verified") throw new NotificationEmailNotVerifiedError(message);
              throw new Error(`the engine refused the document: ${message}`);
            }
          }
        } catch (error) {
          if (error instanceof NotificationEmailNotVerifiedError) throw error;
          if (error instanceof Error && error.message.startsWith("the engine refused")) throw error;
        }
      }
      throw new Error(`POST ${url} failed: ${response.status} ${text}`);
    }
    return response.json();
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

  async function readEip712Domain(address: Hex, label: string): Promise<WalletDomain> {
    const [, name, version, chainIdValue, verifyingContract] = (await cfg.publicClient.readContract({
      address,
      abi: EIP712_DOMAIN_ABI,
      functionName: "eip712Domain",
    })) as Eip712DomainResult;
    const chainId = Number(chainIdValue);
    if (chainId !== cfg.chainId) {
      throw new Error(`${label} eip712Domain() chainId ${chainId} does not match configured chainId ${cfg.chainId}`);
    }
    if (!sameAddress(verifyingContract, address)) {
      throw new Error(`${label} eip712Domain() verifies ${verifyingContract}, not ${address}`);
    }
    return { name, version, chainId, verifyingContract };
  }

  async function readNonce(aa: Hex): Promise<bigint> {
    return (await cfg.publicClient.readContract({
      address: cfg.addresses.entryPoint,
      abi: ENTRY_POINT_ABI,
      functionName: "getNonce",
      args: [aa, 0n],
    })) as bigint;
  }

  function requireSafeAddresses(): SafeLegAddresses {
    if (!cfg.addresses.safe) throw new Error("this deployment configures no Safe singleton, proxy factory or MultiSend");
    return cfg.addresses.safe;
  }

  function configuredDf(adapter: Hex): { adapter: Hex; delegationManager: Hex } {
    const row = cfg.delegationAdapters.df;
    if (!row || !sameAddress(row.adapter, adapter)) throw new Error(`${adapter} is not this chain's configured DF adapter`);
    return row;
  }

  async function assertDfManager(adapter: Hex, blockNumber?: bigint): Promise<Hex> {
    const row = configuredDf(adapter);
    const manager = (await cfg.publicClient.readContract({
      address: adapter,
      abi: ANAFI_DF_ADAPTER_ABI,
      functionName: "delegationManager",
      blockNumber,
    })) as Hex;
    if (!sameAddress(manager, row.delegationManager)) {
      throw new Error(`DF adapter ${adapter} reports manager ${manager}, not configured manager ${row.delegationManager}`);
    }
    return row.delegationManager;
  }

  async function isAdapterLive(adapter: Hex, kind: AccountKind): Promise<boolean> {
    const live = await readLiveDelegationAdapters();
    const liveAdapter = kind === "safe_module" ? live.safe : live.df?.adapter;
    return liveAdapter !== undefined && sameAddress(liveAdapter, adapter);
  }

  async function assertAdapterLive(adapter: Hex, kind: AccountKind): Promise<void> {
    if (!(await isAdapterLive(adapter, kind))) throw new Error(`${adapter} is not the live configured ${kind} adapter`);
  }

  async function predictSafe(eoa: Hex): Promise<Hex> {
    if (!isAddress(eoa, { strict: false })) throw new Error(`owner must be an address, got ${eoa}`);
    const safe = requireSafeAddresses();
    const proxyCreationCode = (await cfg.publicClient.readContract({
      address: safe.proxyFactory,
      abi: SAFE_PROXY_FACTORY_ABI,
      functionName: "proxyCreationCode",
    })) as Hex;
    if (proxyCreationCode === "0x") throw new Error(`Safe proxy factory ${safe.proxyFactory} returned empty proxy creation code`);
    return predictSafeAddress({
      proxyFactory: safe.proxyFactory,
      singleton: safe.singleton,
      singletonL2: safe.singletonL2,
      toL2Setup: safe.toL2Setup,
      proxyCreationCode,
      owner: eoa,
    });
  }

  async function isWalletDeployed(aa: Hex): Promise<boolean> {
    const code = await cfg.publicClient.getCode({ address: aa });
    return code !== undefined && code !== "0x";
  }

  async function readLiveDelegationAdapters(): Promise<DelegationAdapters> {
    return readLiveConfiguredAdapters(cfg.publicClient, cfg.addresses.anafiRegistry, cfg.delegationAdapters);
  }

  async function readAccountAdapter(aa: Hex, kind: AccountKind): Promise<Hex | null> {
    return readClassifiedAccountAdapter({
      publicClient: cfg.publicClient,
      registry: cfg.addresses.anafiRegistry,
      configured: cfg.delegationAdapters,
      account: aa,
      kind,
    });
  }

  async function readDslCommitment(aa: Hex): Promise<OnChainDsl | null> {
    const [hash, version] = (await cfg.publicClient.readContract({
      address: cfg.addresses.dslRegistry,
      abi: ANAFI_DSL_REGISTRY_ABI,
      functionName: "commitments",
      args: [aa],
    })) as [Hex, bigint];
    return version === 0n ? null : { hash, version: Number(version) };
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
    const sealedResponse = responseSealed(await postJson(`/api/wallets/${params.aa}/recover`, { sealed }), "recover reply");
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

  async function requestNotificationEmailCode(params: {
    aa: Hex;
    adapter: Hex;
    email: string;
    eoa: Hex;
  }): Promise<NotificationEmailCodeRequestReply> {
    const canonicalEmail = canonicalNotificationEmail(params.email);
    if (canonicalEmail === null) throw new Error("notification email must be a bare ASCII address without whitespace or display-name syntax");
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
    const sealedReply = responseSealed(
      await postJson(`/api/wallets/${params.aa}/notification_email/request_code`, { sealed }),
      "notification-email request reply",
    );
    const reply = readNotificationEmailCodeRequestReply(JSON.parse(new TextDecoder().decode(await openResponse(secret, sealedReply))) as unknown);
    if (!sameAddress(reply.aa, params.aa)) throw new Error(`notification-email request reply named ${reply.aa}, not ${params.aa}`);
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
    const sealedReply = responseSealed(
      await postJson(`/api/wallets/${params.aa}/notification_email/verify_code`, { sealed }),
      "notification-email verify reply",
    );
    const reply = readNotificationEmailCodeVerifyReply(JSON.parse(new TextDecoder().decode(await openResponse(secret, sealedReply))) as unknown);
    if (!sameAddress(reply.aa, params.aa)) throw new Error(`notification-email verify reply named ${reply.aa}, not ${params.aa}`);
    return reply;
  }

  async function provisionWallet(eoa: Hex): Promise<ProvisionWalletResult> {
    return provisionWalletResponse(await postJson("/api/wallets/provision", { eoa, kind: "safe_1of1" }));
  }

  async function provisionPredictedSafe(params: { safe: Hex; eoa: Hex }): Promise<ProvisionWalletResult> {
    const predicted = await predictSafe(params.eoa);
    if (!sameAddress(predicted, params.safe)) {
      throw new Error(`requested Safe ${params.safe} is not predicted Safe ${predicted}`);
    }
    const provisioned = await provisionWallet(params.eoa);
    if (!sameAddress(provisioned.aa, predicted)) {
      throw new Error(`provisioning returned ${provisioned.aa}, not predicted Safe ${predicted}`);
    }
    if (provisioned.accountKind !== "safe_module") {
      throw new Error(`provisioning returned account kind ${provisioned.accountKind}, not safe_module`);
    }
    return provisioned;
  }

  async function sealDsl(account: Hex, adapter: Hex, yaml: string, salt: Hex): Promise<{ sealed: SealedEnvelope; secret: ResponseSecret }> {
    return sealRequest(await readEngineEncKey(), dslSealInfo(cfg.network, account), dslStagePayload(adapter, salt, yaml));
  }

  async function openDslWarnings(secret: ResponseSecret, sealedWarnings: SealedResponse | undefined): Promise<string[]> {
    if (!sealedWarnings) return [];
    try {
      const opened = await openResponse(secret, sealedWarnings);
      const decoded: unknown = JSON.parse(new TextDecoder().decode(opened));
      const messages = responseRecord(decoded, "stageDsl warnings").messages;
      return Array.isArray(messages) && messages.every((message) => typeof message === "string") ? messages : [];
    } catch (error) {
      console.error("anafi-sdk: could not open the engine's DSL sanity findings", error);
      return [];
    }
  }

  function verifyDslEcho(label: string, staged: StagedDsl, adapter: Hex, salt: Hex, yaml: string): void {
    if (!sameAddress(staged.adapter, adapter)) {
      throw new Error(`${label}: engine echoed adapter ${staged.adapter}, not requested adapter ${adapter}`);
    }
    const expected = dslCommitment(salt, yaml);
    if (staged.commitment.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(`${label}: commitment mismatch — engine echoed ${staged.commitment}, locally computed ${expected}`);
    }
    const now = Math.floor(Date.now() / 1000);
    if (staged.attestationValidUntil <= now) throw new Error(`${label}: attestation already expired`);
    if (staged.attestationValidUntil > now + REASONABLE_ATTESTATION_WINDOW_SECS) {
      throw new Error(`${label}: attestation deadline is further out than a reasonable window`);
    }
  }

  async function stageDsl(account: Hex, adapter: Hex, yaml: string, salt: Hex): Promise<{ staged: StagedDsl; warnings: string[] }> {
    const { sealed, secret } = await sealDsl(account, adapter, yaml, salt);
    const staged = stagedDslResponse(await postJson(`/api/wallets/${account}/dsl/commit/stage`, { sealed }, secret));
    verifyDslEcho("stageDsl", staged, adapter, salt, yaml);
    return { staged, warnings: await openDslWarnings(secret, staged.sealedWarnings) };
  }

  async function sponsorSignSubmit(route: string, unsignedOp: UserOpV07, onStep?: () => void): Promise<unknown> {
    const sponsored = (await postJson(`${route}/sponsor`, { unsignedOp })) as { userOp: UserOpV07 };
    assertSponsoredUnchanged(unsignedOp, sponsored.userOp, cfg.addresses.paymaster);
    onStep?.();
    const domain = await readEip712Domain(unsignedOp.sender, "DeleGator");
    const signature = await cfg.walletClient.signTypedData(userOpTypedData(sponsored.userOp, domain, cfg.addresses.entryPoint));
    return postJson(`${route}/submit`, { userOp: { ...sponsored.userOp, signature } });
  }

  async function signGrant(aa: Hex, adapter: Hex, salt: bigint): Promise<DelegationWire> {
    const manager = await assertDfManager(adapter);
    const [authority, domain] = await Promise.all([
      cfg.publicClient.readContract({ address: manager, abi: DELEGATION_MANAGER_ABI, functionName: "ROOT_AUTHORITY" }) as Promise<Hex>,
      readEip712Domain(manager, "DelegationManager") as Promise<DelegationDomain>,
    ]);
    const unsigned = buildDelegation({ delegate: adapter, delegator: aa, authority, salt });
    const signature = await cfg.walletClient.signTypedData(delegationTypedData(unsigned, domain));
    return { ...unsigned, signature };
  }

  async function readActiveGrant(aa: Hex, adapter: Hex): Promise<DelegationWire | null> {
    configuredDf(adapter);
    const blockNumber = await cfg.publicClient.getBlockNumber({ cacheTime: 0 });
    const manager = await assertDfManager(adapter, blockNumber);
    const [hash, activationBlock] = (await Promise.all([
      cfg.publicClient.readContract({
        address: adapter,
        abi: ANAFI_DF_ADAPTER_ABI,
        functionName: "latestActivatedGrantHash",
        args: [aa],
        blockNumber,
      }),
      cfg.publicClient.readContract({
        address: adapter,
        abi: ANAFI_DF_ADAPTER_ABI,
        functionName: "latestActivatedGrantBlock",
        args: [aa],
        blockNumber,
      }),
    ])) as [Hex, bigint];
    if (hash.toLowerCase() === ZERO_BYTES32) {
      if (activationBlock !== 0n) throw new Error(`DF adapter reports no grant hash but activation block ${activationBlock}`);
      return null;
    }
    if (activationBlock === 0n) throw new Error(`DF adapter reports grant ${hash} without its activation block`);

    const event = getAbiItem({ abi: ANAFI_DF_ADAPTER_ABI, name: "GrantActivated" }) as AbiEvent;
    const logs = (await cfg.publicClient.getLogs({
      address: adapter,
      event,
      args: { delegator: aa, delegationGrantHash: hash },
      fromBlock: activationBlock,
      toBlock: activationBlock,
    })) as { args?: { delegator?: Hex; delegationGrantHash?: Hex; delegation?: DelegationWire } }[];
    if (logs.length !== 1 || !logs[0].args?.delegation) {
      throw new Error(`DF adapter grant ${hash} at block ${activationBlock} did not resolve to exactly one activation log`);
    }
    const grant = logs[0].args.delegation;
    if (!sameAddress(grant.delegator, aa) || !sameAddress(grant.delegate, adapter)) {
      throw new Error(`DF activation log for ${hash} is bound to another delegator or adapter`);
    }
    const computedHash = delegationGrantHash(grant);
    if (computedHash.toLowerCase() !== hash.toLowerCase()) throw new Error(`DF activation log grant hashes to ${computedHash}, not ${hash}`);
    const disabled = (await cfg.publicClient.readContract({
      address: manager,
      abi: DELEGATION_MANAGER_ABI,
      functionName: "disabledDelegations",
      args: [hash],
      blockNumber,
    })) as boolean;
    return disabled ? null : grant;
  }

  async function commitDsl(params: CommitDslParams): Promise<DslCommitSubmitResult> {
    await assertAdapterLive(params.adapter, "df");
    const classified = await readAccountAdapter(params.aa, "df");
    if (!classified || !sameAddress(classified, params.adapter)) throw new Error(`${params.aa} is not served by DF adapter ${params.adapter}`);
    const { staged, warnings } = await stageDsl(params.aa, params.adapter, params.yaml, params.salt);
    const unsignedOp = commitOp({
      feeCaps,
      aa: params.aa,
      nonce: await readNonce(params.aa),
      dslRegistry: cfg.addresses.dslRegistry,
      adapter: params.adapter,
      paymaster: cfg.addresses.paymaster,
      commitment: staged.commitment,
      validUntil: BigInt(staged.attestationValidUntil),
      engineSig: staged.engineSig,
    });
    const submitted = (await sponsorSignSubmit(`/api/wallets/${params.aa}/dsl/commit`, unsignedOp, () =>
      safeOnStep(params.onStep, "userop"))) as Omit<DslCommitSubmitResult, "warnings">;
    return { ...submitted, warnings };
  }

  async function activateGrant(params: ActivateGrantParams): Promise<{ delegation: DelegationWire; result: GrantActivationSubmitResult }> {
    await assertAdapterLive(params.adapter, "df");
    const classified = await readAccountAdapter(params.aa, "df");
    if (!classified || !sameAddress(classified, params.adapter)) throw new Error(`${params.aa} is not served by DF adapter ${params.adapter}`);
    if (params.predecessor && !sameAddress(params.predecessor.delegate, params.adapter)) {
      throw new Error(`predecessor delegates to ${params.predecessor.delegate}, not ${params.adapter}`);
    }
    safeOnStep(params.onStep, "grant");
    const delegation = await signGrant(params.aa, params.adapter, params.salt);
    const nonce = await readNonce(params.aa);
    const unsignedOp = params.predecessor
      ? switchGrantOp({
          feeCaps,
          aa: params.aa,
          nonce,
          adapter: params.adapter,
          delegationManager: configuredDf(params.adapter).delegationManager,
          paymaster: cfg.addresses.paymaster,
          oldDelegation: params.predecessor,
          newDelegation: delegation,
        })
      : activateGrantOp({ feeCaps, aa: params.aa, nonce, adapter: params.adapter, paymaster: cfg.addresses.paymaster, delegation });
    const result = (await sponsorSignSubmit(`/api/wallets/${params.aa}/grant/activate`, unsignedOp, () =>
      safeOnStep(params.onStep, "userop"))) as GrantActivationSubmitResult;
    return { delegation, result };
  }

  async function revokeGrant(params: RevokeGrantParams): Promise<GrantRevocationSubmitResult> {
    const row = configuredDf(params.delegation.delegate);
    if (!sameAddress(params.delegation.delegator, params.aa)) throw new Error("recovered grant belongs to another delegator");
    await assertDfManager(row.adapter);
    if (!(await isAdapterLive(row.adapter, "df"))) {
      throw new Error(
        `This deployment will not pay for the revoke because DF adapter ${row.adapter} is not live. Use the self-funded path instead: call disableDelegation at the canonical DelegationManager from the account itself.`,
      );
    }
    const unsignedOp = revokeOp({
      feeCaps,
      aa: params.aa,
      nonce: await readNonce(params.aa),
      delegationManager: row.delegationManager,
      paymaster: cfg.addresses.paymaster,
      delegation: params.delegation,
    });
    return (await sponsorSignSubmit(`/api/wallets/${params.aa}/grant/revoke`, unsignedOp)) as GrantRevocationSubmitResult;
  }

  async function sendFromWallet(params: SendParams): Promise<SendSubmitResult> {
    const unsignedOp = sendOp({
      feeCaps,
      aa: params.aa,
      nonce: await readNonce(params.aa),
      paymaster: cfg.addresses.paymaster,
      target: params.token ?? params.recipient,
      value: params.token ? 0n : params.amount,
      inner: params.token ? erc20TransferCalldata(params.recipient, params.amount) : "0x",
    });
    return (await sponsorSignSubmit(`/api/wallets/${params.aa}/send`, unsignedOp)) as SendSubmitResult;
  }

  async function readSafeModuleEnabled(safe: Hex, adapter: Hex): Promise<boolean> {
    return (await cfg.publicClient.readContract({
      address: safe,
      abi: SAFE_ABI,
      functionName: "isModuleEnabled",
      args: [adapter],
    })) as boolean;
  }

  async function readSafeNonce(safe: Hex): Promise<bigint> {
    return (await cfg.publicClient.readContract({ address: safe, abi: SAFE_ABI, functionName: "nonce" })) as bigint;
  }

  async function assertSingleOwnerSafe(safe: Hex, eoa?: Hex): Promise<void> {
    const threshold = (await cfg.publicClient.readContract({ address: safe, abi: SAFE_ABI, functionName: "getThreshold" })) as bigint;
    if (threshold !== 1n) throw new Error(`Safe ${safe} has threshold ${threshold}; this client can submit only single-owner Safe transactions`);
    if (eoa) {
      const isOwner = (await cfg.publicClient.readContract({ address: safe, abi: SAFE_ABI, functionName: "isOwner", args: [eoa] })) as boolean;
      if (!isOwner) throw new Error(`${eoa} is not an owner of Safe ${safe}`);
    }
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
      if (entries.length === 0 || sameAddress(next, SAFE_MODULE_LIST_SENTINEL) || sameAddress(next, zeroAddress)) return modules;
      // `start` is exclusive, so the walk resumes after the last module this page returned.
      // From 1.4.1 on `next` is that module; on 1.3.0 it is the first module the page left out,
      // and resuming at it would skip it.
      cursor = entries[entries.length - 1];
    }
    throw new Error(`Safe ${safe} module list exceeded ${SAFE_MODULE_PAGE_LIMIT} pages`);
  }

  async function sponsorSafeExec(safe: Hex, tx: SafeTransaction, onStep?: () => void): Promise<SponsoredSafeExecResult> {
    onStep?.();
    const signature = await cfg.walletClient.signTypedData(safeTxTypedData(safe, cfg.chainId, tx));
    return sponsoredSafeExecResponse(
      await postJson(`/api/wallets/${safe}/safe/sponsor_exec`, {
        network: cfg.network,
        account: safe,
        execTransactionCalldata: execTransactionCalldata(tx, signature),
      }),
    );
  }

  async function assertSafeAdapter(safe: Hex, adapter: Hex, requireLive: boolean): Promise<void> {
    if (!cfg.delegationAdapters.safe || !sameAddress(cfg.delegationAdapters.safe, adapter)) {
      throw new Error(`${adapter} is not this chain's configured Safe adapter`);
    }
    if (requireLive) await assertAdapterLive(adapter, "safe_module");
    const blockNumber = await cfg.publicClient.getBlockNumber({ cacheTime: 0 });
    if (!(await accountMatchesSafeAdapter(cfg.publicClient, safe, adapter, blockNumber))) {
      throw new Error(`${safe} is not a Safe admitted by adapter ${adapter}`);
    }
  }

  async function enableSafeModule(params: { safe: Hex; adapter: Hex }): Promise<SponsoredSafeExecResult> {
    await assertSafeAdapter(params.safe, params.adapter, true);
    await assertSingleOwnerSafe(params.safe);
    const tx = buildSafeCallTransaction(params.safe, buildSafeEnableModuleLeg(params.safe, params.adapter).calldata, await readSafeNonce(params.safe));
    return sponsorSafeExec(params.safe, tx);
  }

  async function disableSafeModule(params: { safe: Hex; adapter: Hex }): Promise<SponsoredSafeExecResult> {
    await assertSafeAdapter(params.safe, params.adapter, false);
    if (!(await isAdapterLive(params.adapter, "safe_module"))) {
      throw new Error(
        `This deployment will not pay for the revoke because Safe adapter ${params.adapter} is not live. Use the self-funded path instead: disable the module from the Safe itself, for example in its own wallet UI.`,
      );
    }
    await assertSingleOwnerSafe(params.safe);
    const predecessor = previousSafeModule(await readSafeModules(params.safe), params.adapter);
    if (!predecessor) throw new Error(`${params.safe} does not have adapter ${params.adapter} enabled`);
    const leg = buildSafeDisableModuleLeg(params.safe, params.adapter, predecessor);
    return sponsorSafeExec(params.safe, buildSafeCallTransaction(leg.target, leg.calldata, await readSafeNonce(params.safe)));
  }

  async function submitSafeDsl(params: {
    safe: Hex;
    adapter: Hex;
    yaml: string;
    salt: Hex;
    enableAdapter: boolean;
    onStep?: (step: "safe") => void;
  }): Promise<DslCommitSubmitResult> {
    const { staged, warnings } = await stageDsl(params.safe, params.adapter, params.yaml, params.salt);
    const commitLeg = buildSafeDslCommitLeg({
      dslRegistry: cfg.addresses.dslRegistry,
      adapter: params.adapter,
      commitment: staged.commitment,
      validUntil: BigInt(staged.attestationValidUntil),
      engineSig: staged.engineSig,
    });
    const nonce = await readSafeNonce(params.safe);
    const tx = params.enableAdapter
      ? buildSafeBatchTransaction(requireSafeAddresses().multiSend, [buildSafeEnableModuleLeg(params.safe, params.adapter), commitLeg], nonce)
      : buildSafeCallTransaction(commitLeg.target, commitLeg.calldata, nonce);
    const relayed = await sponsorSafeExec(params.safe, tx, () => safeOnStep(params.onStep, "safe"));
    return relayed.success
      ? { txHash: relayed.txHash, kind: "committed", warnings }
      : { txHash: relayed.txHash, kind: "inner_reverted", warnings };
  }

  async function armSafe(params: {
    safe: Hex;
    eoa: Hex;
    adapter: Hex;
    yaml: string;
    salt: Hex;
    onStep?: (step: "safe") => void;
  }): Promise<DslCommitSubmitResult> {
    if (!(await isWalletDeployed(params.safe))) {
      await provisionPredictedSafe({ safe: params.safe, eoa: params.eoa });
    }
    await assertSafeAdapter(params.safe, params.adapter, true);
    await assertSingleOwnerSafe(params.safe, params.eoa);
    const enabled = await readSafeModuleEnabled(params.safe, params.adapter);
    return submitSafeDsl({ ...params, enableAdapter: !enabled });
  }

  async function commitDslFromSafe(params: {
    safe: Hex;
    adapter: Hex;
    yaml: string;
    salt: Hex;
    onStep?: (step: "safe") => void;
  }): Promise<DslCommitSubmitResult> {
    await assertSafeAdapter(params.safe, params.adapter, true);
    await assertSingleOwnerSafe(params.safe);
    if (!(await readSafeModuleEnabled(params.safe, params.adapter))) {
      throw new Error(`Safe ${params.safe} has not enabled adapter ${params.adapter}`);
    }
    return submitSafeDsl({ ...params, enableAdapter: false });
  }

  return {
    readEngineEncKey,
    predictSafe,
    isWalletDeployed,
    readLiveDelegationAdapters,
    readAccountAdapter,
    readDslCommitment,
    recover,
    requestNotificationEmailCode,
    verifyNotificationEmailCode,
    readActiveGrant,
    provisionWallet,
    provisionPredictedSafe,
    commitDsl,
    activateGrant,
    revokeGrant,
    send: sendFromWallet,
    getActivity: (aa) => getActivity(cfg.backendUrl, aa, fetchImpl),
    discoverAccounts: (eoa) => fetchAccountSuggestions(cfg.backendUrl, eoa, fetchImpl),
    readSafeModuleEnabled,
    enableSafeModule,
    disableSafeModule,
    armSafe,
    commitDslFromSafe,
  };
}
