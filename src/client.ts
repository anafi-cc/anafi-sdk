import { bytesToHex, encodeFunctionData, getAbiItem, hexToBytes, zeroAddress, type AbiEvent } from "viem";
import {
  ANAFI_DSL_REGISTRY_ABI,
  ANAFI_REGISTRY_ABI,
  ANAFI_SAFE_MODULE_ABI,
  ANAFI_WALLET_FACTORY_ABI,
  DELEGATION_MANAGER_ABI,
  EIP712_DOMAIN_ABI,
  ENTRY_POINT_ABI,
  SAFE_ABI,
} from "./abi";
import { discoverAccounts as fetchAccountSuggestions, type DiscoverAccountsResponse } from "./accounts";
import { getActivity, type ActivityItem } from "./activity";
import { assertBytes32Hex, dslCommitment, dslStagePayload } from "./dsl";
import { buildDelegation, delegationTypedData, type DelegationDomain, type DelegationWire } from "./grant";
import { CONFIDENTIAL_CALL_REQUEST_INFO, openResponse, sealRequest, type ResponseSecret, type SealedResponse } from "./channel";
import { assertRecoverResponseSignedByEngine, type RecoveredUserState, type RecoverResponsePayload } from "./recover";
import {
  buildSafeBatchTransaction,
  buildSafeCallTransaction,
  execTransactionCalldata,
  previousSafeModule,
  safeModuleGrantLegs,
  safeModuleRevocationLegs,
  safeTxTypedData,
  SAFE_MODULE_LIST_SENTINEL,
  type SafeTransaction,
} from "./safe";
import { dslSealInfo, seal, type SealedEnvelope } from "./seal";
import { NETWORK_CHAIN_IDS, NETWORKS, type Hex, type Network } from "./types";
import {
  activateGrantOp,
  assertSponsoredUnchanged,
  commitOp,
  erc20TransferCalldata,
  onboardOp,
  predeployWalletDomain,
  revokeOp,
  sendOp,
  switchGrantOp,
  userOpTypedData,
  type UserOpV07,
  type WalletDomain,
} from "./userop";

/**
 * Contract addresses the client needs, beyond the per-wallet `aa` each call
 * already takes.
 *
 * Larger than it used to be because the client now **builds** every operation
 * it signs (`design/2026-07-29_flow-signature-redesign.md` §9.1): the backend
 * no longer hands back an assembled op, so every contract an op's calldata
 * targets has to be named here. `delegationManager` is the exception — it is
 * read from `anafiRegistry` rather than configured, so the two can never
 * disagree.
 */
export interface AnafiClientAddresses {
  anafiRegistry: Hex;
  dslRegistry: Hex;
  walletFactory: Hex;
  caveatEnforcer: Hex;
  entryPoint: Hex;
  /** The verifying paymaster every sponsored op names, and the address the
   * sponsor's response is checked against (see `assertSponsoredUnchanged`). */
  paymaster: Hex;
  /**
   * The Safe leg's contracts, where the deployment serves that leg.
   *
   * Absent is a first-class state, not a misconfiguration: the module is
   * Anafi's to deploy and `MultiSend` is the chain's own, so a live deployment
   * can predate either. Every Safe call refuses with a named error when it is
   * absent rather than reaching for a zero address.
   */
  safe?: SafeLegAddresses;
}

/** The contracts the Safe leg's owner-door calls target. */
export interface SafeLegAddresses {
  /** `AnafiSafeModule` — the module an account enables at its Safe door. */
  anafiSafeModule: Hex;
  /** Safe's `MultiSend`, which the grant and revocation batches delegatecall.
   * A public chain carries the canonical v1.3.0+ deployment; a local chain
   * carries whatever the stack deployed. */
  multiSend: Hex;
}

/**
 * The viem `PublicClient` methods this SDK calls. Kept to those, rather than
 * importing viem's full `PublicClient` type, so a test can stub it with a bare
 * object instead of standing up a real client.
 */
export interface AnafiPublicClient {
  readContract(args: { address: Hex; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<unknown>;
  /** The code at an address, `undefined` where the node reported none — the
   * read behind {@link AnafiClient.isWalletDeployed}. Typed as viem's own
   * `getCode` answers it. */
  getCode(args: { address: Hex }): Promise<Hex | undefined>;
  /**
   * Needed by {@link AnafiClient.readActiveGrant}: `activateGrant` writes
   * no storage, so a wallet's grants are readable only as logs.
   *
   * Typed narrowly enough for viem's own heavily-overloaded `getLogs` to
   * satisfy it — `toBlock` must be the `"latest"` literal rather than `string`,
   * and the single-`event` form must not mention `events`, or the assignment
   * fails against every branch of viem's parameter union.
   */
  getLogs(args: { address: Hex; event: AbiEvent; args?: Record<string, unknown>; fromBlock?: bigint; toBlock?: bigint | "latest" }): Promise<unknown[]>;
  /** The chain head, needed only when {@link AnafiClientConfig.logScan} makes
   * the grant scan chunked — an unchunked scan never asks. */
  getBlockNumber(): Promise<bigint>;
}

/**
 * The one viem `WalletClient` method this SDK calls: EIP-712 typed-data
 * signing, both for a UserOp ({@link userOpTypedData}) and for a delegation
 * grant ({@link delegationTypedData}).
 *
 * There is no `signMessage` here any more. The old flows wrapped every engine
 * push in an owner-signed `personal_sign` envelope; the redesign removed that
 * prompt entirely — a staged DSL is inert until the owner signs the one
 * `commitDsl` operation that names its commitment, so the push needs no
 * authentication of its own. Every signature this SDK requests is now EIP-712,
 * which is also the reason wallets stopped flagging them: an opaque raw-bytes
 * prompt is exactly what MetaMask classifies as signature farming.
 *
 * `data` is untyped because the two typed-data shapes have different
 * `types`/`message` literals; the wallet consumes whichever is passed verbatim.
 */
export interface AnafiWalletClient {
  signTypedData(data: unknown): Promise<Hex>;
  /**
   * EIP-191 `personal_sign`, used by exactly one flow: the SIWE message that
   * authorises {@link AnafiClient.recover}.
   *
   * This is not a return of the old request-authentication envelope. That
   * signed opaque bytes, which is what wallets flag; a SIWE message is
   * human-readable text a wallet renders as a sign-in card, and it authorises a
   * *read* rather than any on-chain action. Do not reach for this method for
   * anything else.
   */
  signMessage(args: { account: Hex; message: string }): Promise<Hex>;
}

/** Configuration for {@link createAnafiClient}. */
export interface AnafiClientConfig {
  /** Base URL of the backend's `/api` surface, e.g. `http://localhost:8080`. */
  backendUrl: string;
  /**
   * The chain the wallet and the backend are both expected to be on. Every
   * on-chain domain this client signs against is read fresh from the contract
   * and cross-checked against this value, so a misconfigured RPC endpoint
   * (pointed at the wrong network) fails loudly instead of silently producing a
   * signature for the wrong chain. Onboarding is the one flow that cannot read
   * its domain — the wallet does not exist yet — so there this value is the
   * only source for the domain's `chainId`.
   */
  chainId: number;
  /**
   * The chain this client talks to, as its canonical token ({@link Network}).
   *
   * Required, because every rule commit seals its document under a tag that
   * carries the token ({@link dslSealInfo}): a client without one could not
   * produce an envelope the engine opens, and a client naming another chain
   * seals for a deployment that refuses it. It must name the same chain as
   * {@link AnafiClientConfig.chainId} — {@link createAnafiClient} refuses the
   * pair otherwise, since the two are one fact and only one of them reaches
   * the seal.
   */
  network: Network;
  /**
   * The domain a SIWE `/recover` message must carry, which must equal the
   * engine's configured `siwe_client_domain`. EIP-4361's `domain` is the
   * authority of the page *requesting* the signature, so this is the front
   * end's own origin — defaulting to `window.location.host` is therefore right
   * rather than a guess, and naming it explicitly is for a caller served on a
   * different origin than the one the engine was configured with.
   */
  recoverDomain?: string;
  addresses: AnafiClientAddresses;
  /**
   * The ERC-20 `approve` spenders every grant this client signs permits — the
   * `approveSpenderAllowlist` of the enforcer terms (`grant.ts`'s
   * `enforcerTerms`). A per-chain fact, like {@link AnafiClientAddresses}:
   * omitted or empty, the grant forbids all approvals, which suits a chain
   * the engine never swaps on; a deployment whose rules can `exchange` must
   * list the chain's canonical swap router here, or every swap's approve
   * reverts `ApproveSpenderNotAllowed()` on chain.
   */
  approveSpenderAllowlist?: readonly Hex[];
  /**
   * How {@link AnafiClient.readActiveGrant}'s `GrantActivated` scan walks the
   * chain. Omitted, the scan is one full-range `eth_getLogs` from block 0 —
   * correct and cheap on a dev chain, and exactly what public RPC endpoints
   * refuse on a real one (rpc.xlayer.tech caps the range at 100 blocks,
   * Alchemy at 10,000). A real deployment sets both fields: `fromBlock` is the
   * registry's own deployment block (no grant can precede the contract), and
   * `chunkBlocks` the provider's range cap, at which point the scan walks
   * backward from the head in `chunkBlocks`-sized windows and stops at the
   * newest hit — the recent-grant case pays one request, and only a grantless
   * wallet's scan walks all the way down to `fromBlock`.
   */
  logScan?: {
    /** The block the scan never looks behind — the registry's deployment block. */
    fromBlock: bigint;
    /** Maximum blocks per `eth_getLogs` request — the RPC provider's range cap. */
    chunkBlocks: bigint;
  };
  publicClient: AnafiPublicClient;
  walletClient: AnafiWalletClient;
  /** Defaults to the global `fetch` if omitted. */
  fetchImpl?: typeof fetch;
}

/** `POST /api/wallets/provision`'s response — `core/client/src/api.rs`'s `ProvisionWalletResp`. */
export interface ProvisionWalletResult {
  aa: Hex;
  /**
   * The delegation leg the provisioned account serves. Which shape the route
   * created is the deployment's choice unless a request names one, so the
   * response says which lifecycle the caller now has to drive.
   */
  accountKind: "df" | "safe_module" | "erc7579";
  kind: "deployed" | "already_deployed";
  txHash?: Hex;
}

/**
 * Which signature a flow is currently asking the wallet for.
 *
 * `"grant"` is the delegation's own EIP-712 signature; `"userop"` is the
 * account signature over the operation. A flow that has no grant to sign
 * (`update_dsl`, `revoke`, `send`) only ever reports `"userop"` — that single
 * prompt is the whole flow.
 */
export type SignStep = "grant" | "userop";

/** Which signature `commitDsl` is asking for — one, always. */
export type CommitStep = Extract<SignStep, "userop">;
/** Which signature `activateGrant` is asking for. */
export type ActivateStep = SignStep;
/**
 * Which signature `onboard` is asking for.
 *
 * The flow asks for `"grant"` then `"userop"` — two prompts, one transaction —
 * whether the wallet is fresh (the op deploys it via `initCode`) or already
 * deployed with no live grant (the same batch, no deploy). The one exception
 * is a wallet that already holds a live grant — the recovery from a re-arm
 * whose commit reverted after its activation landed — which rotates that grant
 * and then commits separately, asking for a third prompt, `"commit"`: the
 * rule-commit operation that follows the handover (see
 * {@link AnafiClient.onboard}).
 */
export type OnboardStep = SignStep | "commit";

export interface OnboardParams {
  /** The owner EOA. The wallet address is derived from it on chain — and, when
   * that wallet does not exist yet, deployed by the operation this signs. */
  eoa: Hex;
  yaml: string;
  salt: Hex;
  /** The first grant's `per_tx_max` cap, in the token's base units. */
  perTxMax: bigint;
  /** The first grant's salt — fresh per activation, so a re-grant with
   * identical caveats is still a distinct grant. */
  grantSalt: bigint;
  /** Called immediately before each wallet signature is requested. */
  onStep?: (step: OnboardStep) => void;
}

export interface CommitDslParams {
  aa: Hex;
  /** The owner EOA, which `.../sponsor` re-derives the wallet from before it
   * agrees to pay for the operation. */
  eoa: Hex;
  yaml: string;
  salt: Hex;
  onStep?: (step: CommitStep) => void;
}

export interface ActivateGrantParams {
  aa: Hex;
  eoa: Hex;
  perTxMax: bigint;
  salt: bigint;
  /**
   * The grant this one takes over from, if the wallet currently has a live one.
   *
   * The whole signed struct, not its hash: rotating means *disabling* that
   * grant, and `disableDelegation` takes the struct. Given it, this becomes the
   * atomic handover — one operation that disables the old grant and activates
   * the new one — because the registry refuses a successor while the grant it
   * recorded is still enabled. Omitted (a first grant, or one resumed after a
   * revoke), the operation is a plain single-call activation.
   */
  predecessor?: DelegationWire;
  onStep?: (step: ActivateStep) => void;
}

export interface RevokeGrantParams {
  aa: Hex;
  eoa: Hex;
  delegation: DelegationWire;
}

export interface SendParams {
  aa: Hex;
  eoa: Hex;
  recipient: Hex;
  amount: bigint;
  /** The ERC-20 to move, or omitted for the chain's native coin. */
  token?: Hex;
}

/**
 * `POST .../onboard/submit`'s response — `core/client/src/api.rs`'s `SubmitOnboardResp`.
 *
 * The discriminant is `outcome`, not `kind`. Onboarding shares that spelling
 * with grant activation while the commit, revoke, send and provision responses
 * all use `kind`; the split is in the Rust `#[serde(tag = …)]` attributes and
 * there is no rule to infer it from, so each of these types is transcribed
 * from its own enum rather than assumed to match its neighbours.
 */
export interface OnboardSubmitResult {
  txHash: Hex;
  outcome: "onboarded" | "inner_reverted";
  delegationGrantHash?: Hex;
  dslCommitment?: Hex;
  dslVersion?: number;
  revertReason?: Hex;
  /** See {@link DslCommitSubmitResult.warnings} — onboarding stages a DSL too. */
  warnings: string[];
}

/** `POST .../dsl/commit/submit`'s response — `core/client/src/api.rs`'s `SubmitDslCommitResp`. */
export interface DslCommitSubmitResult {
  txHash: Hex;
  kind: "committed" | "inner_reverted";
  revertReason?: Hex;
  /**
   * The engine's sanity findings over the document, one rendered line each, in
   * the order the pass reports them. Empty for a clean document.
   *
   * Unlike the fields above this one does not come from `submit`. It is opened
   * from the sealed reply the *stage* leg carried, under a key derived when this
   * client sealed the push — which is why the relaying backend never saw it, and
   * why the findings are free to quote rule names and addresses. It is merged in
   * here because a caller wants one result, not two.
   *
   * Advisory, never a verdict: a document with findings still commits, and
   * `kind` says nothing about them. Show them; do not gate on them.
   */
  warnings: string[];
}

/** `POST .../grant/activate/submit`'s response — `core/client/src/api.rs`'s `SubmitGrantActivationResp`. */
export interface GrantActivationSubmitResult {
  txHash: Hex;
  outcome: "activated" | "inner_reverted";
  delegationGrantHash?: Hex;
  revertReason?: Hex;
}

/** `POST .../grant/revoke/submit`'s response — `core/client/src/api.rs`'s `SubmitGrantRevocationResp`. */
export interface GrantRevocationSubmitResult {
  txHash: Hex;
  kind: "revoked" | "inner_reverted";
  delegationGrantHash?: Hex;
  revertReason?: Hex;
}

/** `POST .../send/submit`'s response — `core/client/src/api.rs`'s `SubmitSendResp`. */
export interface SendSubmitResult {
  txHash: Hex;
  kind: "sent" | "inner_reverted";
  revertReason?: Hex;
}

/** The wallet's committed DSL as the registry records it. */
export interface OnChainDsl {
  /** `keccak256(salt ‖ yaml)` of the committed document. */
  hash: Hex;
  /** The registry's per-wallet monotonic counter for this wallet. */
  version: number;
}

/** `POST /api/safe/sponsor_exec`'s response — `core/client/src/api.rs`'s
 * `SponsorSafeExecResp`. `success` is the inner call's outcome under a Safe
 * that chose not to revert for it. */
export interface SponsoredSafeExecResult {
  txHash: Hex;
  success: boolean;
}

/** The Safe leg's grant, as the module records it. `enabled` false is the
 * whole of "this Safe has not granted Anafi", since the module's own state is
 * the grant — there is no struct anywhere else. */
export interface SafeModuleGrant {
  enabled: boolean;
  /** What each redemption leg executes against: the Safe itself, or a
   * Zodiac-style modifier in front of it. */
  avatar: Hex;
}

/**
 * Submits one owner-door transaction from the Safe owner's own account, and
 * resolves once it has landed successfully.
 *
 * Supplied by the caller rather than driven through this SDK's wallet client,
 * because sending a transaction — unlike signing one — is the wallet library's
 * own surface, and the caller already holds it. A submitter must reject rather
 * than resolve when the transaction reverts: the flows here report success on
 * resolution.
 */
export type SafeOwnerSubmitter = (call: { to: Hex; data: Hex }) => Promise<Hex>;

/** The rule commit a Safe makes through its own owner door — self-funded,
 * because committing is not a call the deployment's payment policy funds. */
export interface CommitDslFromSafeParams {
  safe: Hex;
  yaml: string;
  salt: Hex;
  /** How the owner-signed `execTransaction` reaches the chain. */
  submit: SafeOwnerSubmitter;
}

export interface AnafiClient {
  readEngineEncKey(): Promise<Uint8Array>;
  /** The deterministic CREATE2 address of `eoa`'s wallet, whether or not it is
   * deployed — the address onboarding names as `sender` before deploying it. */
  predictWallet(eoa: Hex): Promise<Hex>;
  /** Whether that wallet already has code. Throws where the read failed
   * rather than answering `false`, which is a claim about the account. */
  isWalletDeployed(aa: Hex): Promise<boolean>;
  /** The wallet's committed DSL commitment and version, or `null` if it has
   * never committed one. The hash alone — the plaintext is confidential and
   * lives only with the client and the engine (see {@link AnafiClient.recover}). */
  readDslCommitment(aa: Hex): Promise<OnChainDsl | null>;
  /** Read the wallet's state back from the engine, gated by a SIWE signature.
   * The only way to recover a committed DSL's plaintext. */
  recover(params: { aa: Hex; eoa: Hex }): Promise<RecoveredUserState>;
  /** The grant the wallet currently holds on chain, or `null` if it holds none.
   * This — not any local bookkeeping — is what decides between
   * {@link AnafiClient.onboard} and the steady-state flows. */
  readActiveGrant(aa: Hex): Promise<DelegationWire | null>;
  provisionWallet(eoa: Hex): Promise<ProvisionWalletResult>;
  onboard(params: OnboardParams): Promise<{ aa: Hex; delegation: DelegationWire; result: OnboardSubmitResult }>;
  commitDsl(params: CommitDslParams): Promise<DslCommitSubmitResult>;
  activateGrant(params: ActivateGrantParams): Promise<{ delegation: DelegationWire; result: GrantActivationSubmitResult }>;
  revokeGrant(params: RevokeGrantParams): Promise<GrantRevocationSubmitResult>;
  send(params: SendParams): Promise<SendSubmitResult>;
  getActivity(aa: Hex): Promise<ActivityItem[]>;
  /** The accounts this EOA might want to use, from every source the backend
   * has. Advisory: nothing here authorizes anything, and every action on one
   * of these addresses is authorized by that account's own signers. */
  discoverAccounts(eoa: Hex): Promise<DiscoverAccountsResponse>;
  /** The grant `safe` has recorded at Anafi's module — the Safe leg's
   * counterpart of {@link AnafiClient.readActiveGrant}. */
  readSafeModuleGrant(safe: Hex): Promise<SafeModuleGrant>;
  /** Grant Anafi over `safe`: one owner signature over the enable batch, which
   * the backend relays and pays for. */
  enableSafeModule(params: { safe: Hex; avatar?: Hex }): Promise<SponsoredSafeExecResult>;
  /** End that grant, through the same door and the same sponsored relay. */
  disableSafeModule(params: { safe: Hex }): Promise<SponsoredSafeExecResult>;
  /** Commit a rule for `safe` through its owner door — the Safe leg's
   * {@link AnafiClient.commitDsl}. */
  commitDslFromSafe(params: CommitDslFromSafeParams): Promise<DslCommitSubmitResult>;
}

type Eip712DomainResult = readonly [Hex, string, string, bigint, Hex, Hex, readonly bigint[]];

/**
 * The engine's attestation must be in the future and not implausibly far out.
 *
 * A looser bound than the engine's own TTL on purpose: that constant lives in
 * `anafi-engine` and is not published, so a client rejects a deadline it could
 * never use rather than pinning a server-internal number it would then have to
 * chase.
 */
const REASONABLE_ATTESTATION_WINDOW_SECS = 3600;

/** Liveness backstop for every backend call — see `postJson`. */
const REQUEST_TIMEOUT_MS = 180_000;

/** How many modules one `getModulesPaginated` read asks for. Comfortably past
 * what any Safe a person operates carries, so the walk below is one call in
 * every ordinary case. */
const SAFE_MODULE_PAGE_SIZE = 50n;

/** How many pages that walk will read before it answers with what it has —
 * the bound that keeps a malformed list from looping forever. */
const SAFE_MODULE_PAGE_LIMIT = 20;

/**
 * Calls `onStep` and never lets it derail the flow it is only meant to observe.
 *
 * `onStep` runs synchronously inside an `async` flow body, so an uncaught throw
 * (a React state update that throws, say) would become a promise rejection and
 * abort the rest of the flow — in `onboard` and `activateGrant` specifically, a
 * throw from the `"userop"` step would abort *after* the wallet already produced
 * a real EIP-712 grant signature, discarding a signature the user approved over
 * an unrelated UI bug. Logs via `console.warn` rather than swallowing silently,
 * so a genuine callback bug stays visible.
 */
function safeOnStep<Step>(onStep: ((step: Step) => void) | undefined, step: Step): void {
  if (!onStep) return;
  try {
    onStep(step);
  } catch (err) {
    console.warn(`onStep(${String(step)}) threw; continuing the flow`, err);
  }
}

/**
 * The engine's sealed refusal out of a failed stage call, opened under the
 * push's own response secret — `openDslWarnings`' twin on the failure path.
 *
 * A document that opened at the engine but failed validation answers `422`
 * with `{"error": "invalid_dsl", "sealed_error": …}`: the engine's exact
 * words, sealed because they quote document content the relaying backend must
 * not read. Only the client that sealed the push holds the key, and it also
 * holds the document, so it learns nothing it did not write.
 *
 * Returns `null` for any other body — an older engine's static line, a
 * staging-cap `429`, a backend error, a reply that will not open — and the
 * caller keeps its generic status + text error. Never throws: a broken
 * refusal reply must not mask the failure it describes.
 */
async function openDslRefusal(secret: ResponseSecret, errorBody: string): Promise<string | null> {
  let sealedError: SealedResponse;
  try {
    const body = JSON.parse(errorBody) as { error?: string; sealed_error?: SealedResponse };
    if (body.error !== "invalid_dsl" || body.sealed_error === undefined) return null;
    sealedError = body.sealed_error;
  } catch {
    // Not JSON at all — an older engine's static line, a backend error. The
    // expected non-refusal case, so no console noise.
    return null;
  }
  try {
    const opened = await openResponse(secret, sealedError);
    const message = (JSON.parse(new TextDecoder().decode(opened)) as { message?: string }).message;
    return message ? message : null;
  } catch (err) {
    // The body claimed to carry a refusal and it did not open — that IS an
    // anomaly worth a console line, unlike the legacy body above.
    console.error("anafi-sdk: could not open the engine's sealed DSL refusal", err);
    return null;
  }
}

/**
 * Rejects a config whose `network` is not a known token, or whose `network`
 * and `chainId` name different chains.
 *
 * The two are one fact spelled twice — the token goes into the DSL seal's
 * domain tag, the chain id into every EIP-712 domain the client signs under and
 * cross-checks against chain — so a mismatched pair type-checks and then
 * produces envelopes the engine on `chainId`'s chain cannot open, with nothing
 * failing until a `422` reaches the browser. Checked at construction, where
 * both values are in hand, rather than at the first seal.
 *
 * Membership comes first, so a token from outside the union — reachable only
 * from JavaScript, which the union cannot constrain — is refused as an unknown
 * network rather than as a mismatch against the `undefined` its table lookup
 * returns.
 */
function assertNetworkMatchesChainId(network: Network, chainId: number): void {
  if (!(NETWORKS as readonly string[]).includes(network)) {
    throw new Error(`network must be one of ${NETWORKS.join(", ")}, got ${JSON.stringify(network)}`);
  }
  const expected = NETWORK_CHAIN_IDS[network];
  if (expected !== chainId) {
    throw new Error(`network ${network} is chain ${expected}, not the configured chainId ${chainId}`);
  }
}

export function createAnafiClient(cfg: AnafiClientConfig): AnafiClient {
  assertNetworkMatchesChainId(cfg.network, cfg.chainId);
  const fetchImpl = cfg.fetchImpl ?? fetch;

  /**
   * `pushResponseSecret` belongs to the two stage calls: the response secret
   * of the sealed push this call relays. When the engine refuses the document
   * with a sealed `invalid_dsl` body, it opens the refusal so the thrown
   * error carries the engine's own words instead of the opaque status line.
   */
  async function postJson(path: string, body: unknown, pushResponseSecret?: ResponseSecret): Promise<unknown> {
    const url = `${cfg.backendUrl}${path}`;
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      // `fetch` has no default timeout, and the slowest call here (`.../submit`,
      // which waits on a real receipt) is exactly the one a UI renders as an
      // indefinite spinner. Without this, a dropped or starved connection is
      // indistinguishable from work still in progress — forever. The bound is
      // deliberately generous: it is a liveness backstop, not a latency budget,
      // and must not fire on a submit merely waiting for a slow block.
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text();
      if (pushResponseSecret) {
        const refusal = await openDslRefusal(pushResponseSecret, text);
        if (refusal) throw new Error(`the engine refused the document: ${refusal}`);
      }
      throw new Error(`POST ${url} failed: ${res.status} ${text}`);
    }
    return res.json();
  }

  /**
   * Reads `AnafiRegistry.engineEncKey()` fresh on every call (no caching), so
   * a rotated key can never silently break sealing with a stale one.
   *
   * **Hazard:** the on-chain value is a `bytes32` hex string, and `seal()`
   * wants raw bytes. viem's `hexToBytes` left-pads an odd-length hex string
   * with a leading zero nibble instead of rejecting it, silently corrupting the
   * first byte while still producing 32 bytes — a bug a post-decode length
   * check cannot catch. `dsl.ts`'s `assertBytes32Hex` is the shared, pre-decode
   * shape guard that already covers this class of bug (originally written for
   * `salt`); reused here rather than re-deriving an equivalent check.
   */
  async function readEngineEncKey(): Promise<Uint8Array> {
    const raw = (await cfg.publicClient.readContract({
      address: cfg.addresses.anafiRegistry,
      abi: ANAFI_REGISTRY_ABI,
      functionName: "engineEncKey",
    })) as Hex;
    assertBytes32Hex(raw, "engineEncKey");
    return hexToBytes(raw);
  }

  /**
   * Reads `AnafiRegistry.engineSigKey()` fresh on every call, for the same
   * reason {@link readEngineEncKey} is: it is the identity a rotation moves,
   * and a cached one would reject every reply the new key signs.
   *
   * An address rather than a `bytes32`, because this key is only ever used to
   * check a recovered ECDSA signer — the registry publishes it in the form the
   * check needs.
   */
  async function readEngineSigKey(): Promise<Hex> {
    return (await cfg.publicClient.readContract({
      address: cfg.addresses.anafiRegistry,
      abi: ANAFI_REGISTRY_ABI,
      functionName: "engineSigKey",
    })) as Hex;
  }

  /** Read `address`'s ERC-5267 `eip712Domain()`, cross-checked against `cfg.chainId`. */
  async function readEip712Domain(address: Hex, label: string): Promise<{ name: string; version: string; chainId: number; verifyingContract: Hex }> {
    const result = (await cfg.publicClient.readContract({
      address,
      abi: EIP712_DOMAIN_ABI,
      functionName: "eip712Domain",
    })) as Eip712DomainResult;
    const [, name, version, domainChainId, verifyingContract] = result;
    const chainId = Number(domainChainId);
    if (chainId !== cfg.chainId) {
      throw new Error(`${label} eip712Domain() chainId ${chainId} does not match the configured chainId ${cfg.chainId} — wrong RPC endpoint?`);
    }
    return { name, version, chainId, verifyingContract };
  }

  /**
   * The AA wallet's own EIP-712 domain (`MultiSigDeleGator` / `1` / `chainId` /
   * the wallet address) — the domain a UserOp is signed under.
   *
   * **Hazard:** this must be read from chain, not hardcoded — it differs
   * between the proxy and the implementation, and a stale domain would produce
   * a well-formed signature the wallet's own
   * `getPackedUserOperationTypedDataHash` rejects. The one exception is
   * onboarding, where there is no deployed wallet to read and
   * {@link predeployWalletDomain} constructs it instead.
   */
  async function readWalletDomain(aa: Hex): Promise<WalletDomain> {
    return readEip712Domain(aa, "wallet");
  }

  /** `AnafiRegistry.delegationManager()` — read from chain rather than added as
   * a separate config field, so the two can never disagree. Both
   * {@link readDelegationManagerDomain} and {@link readRootAuthority} need it;
   * they take it as a parameter rather than each re-fetching it, so a caller
   * that needs both reads it exactly once. */
  async function readDelegationManagerAddress(): Promise<Hex> {
    return (await cfg.publicClient.readContract({
      address: cfg.addresses.anafiRegistry,
      abi: ANAFI_REGISTRY_ABI,
      functionName: "delegationManager",
    })) as Hex;
  }

  /**
   * The `DelegationManager`'s own EIP-712 domain — the domain a delegation
   * grant is signed under.
   *
   * Deliberately **not** the AA wallet's domain. `activateGrant` now does
   * verify the delegation's own signature on chain (exactly as the
   * DelegationManager will at redemption), so a wrong domain here fails at
   * activation rather than silently at some later redemption — but it is still
   * read rather than assumed, because the value that must match is the
   * manager's, not this SDK's idea of it.
   */
  async function readDelegationManagerDomain(delegationManager: Hex): Promise<DelegationDomain> {
    return readEip712Domain(delegationManager, "DelegationManager");
  }

  /**
   * `DelegationManager.ROOT_AUTHORITY()` — the sentinel a root-level (no
   * parent) delegation's `authority` must equal. The vendored Delegation
   * Framework defines this as 32 bytes of `0xff`, **not** zero
   * (`DelegationManager.sol:38`); `redeemDelegations` reverts
   * `InvalidAuthority()` for any other value on a parentless delegation.
   *
   * Read fresh from chain rather than hardcoded, so this SDK survives the
   * Delegation Framework ever changing the constant — see
   * {@link buildDelegation}'s doc comment for the concrete bug that replaced.
   */
  async function readRootAuthority(delegationManager: Hex): Promise<Hex> {
    return (await cfg.publicClient.readContract({
      address: delegationManager,
      abi: DELEGATION_MANAGER_ABI,
      functionName: "ROOT_AUTHORITY",
    })) as Hex;
  }

  /** The account's next EntryPoint nonce under 192-bit key `0` — the one op
   * input a client cannot derive locally. Defined for an address with no code
   * yet (it reads `0`), which is what makes the onboard op buildable. */
  async function readNonce(aa: Hex): Promise<bigint> {
    return (await cfg.publicClient.readContract({
      address: cfg.addresses.entryPoint,
      abi: ENTRY_POINT_ABI,
      functionName: "getNonce",
      args: [aa, 0n],
    })) as bigint;
  }

  async function predictWallet(eoa: Hex): Promise<Hex> {
    return (await cfg.publicClient.readContract({
      address: cfg.addresses.walletFactory,
      abi: ANAFI_WALLET_FACTORY_ABI,
      functionName: "getAddress",
      args: [eoa],
    })) as Hex;
  }

  /**
   * Whether the wallet exists yet, read as the code at its address.
   *
   * **Answers `false` only for an address a node reported no code at, and
   * throws for every read that did not answer.** The two are different facts:
   * an RPC blip, a 429, a timeout or a hostile provider reported as "no code"
   * reads to every caller as an account that can have granted nothing, which
   * takes the controls over a live grant off the page.
   */
  async function isWalletDeployed(aa: Hex): Promise<boolean> {
    const code = await cfg.publicClient.getCode({ address: aa });
    return code !== undefined && code !== "0x";
  }

  /**
   * The grant this wallet currently holds, read from chain rather than
   * remembered.
   *
   * The registry records only the *hash* of a wallet's latest activation
   * (`latestActivatedGrantHash`), and revoking or rotating needs the whole
   * signed struct, so the struct has to come from the `GrantActivated` logs.
   * Newest first, returning the first one the `DelegationManager` does not
   * report as disabled — which is the grant a rotation must disable, since the
   * registry refuses a successor while it is enabled.
   *
   * Without {@link AnafiClientConfig.logScan} this is one full-range request —
   * fine on a dev chain, refused by real providers' range caps. With it, the
   * scan walks backward from the head in capped windows and stops at the
   * newest window that answers, so the live-grant case (a grant activated
   * recently) costs one request and only a grantless wallet walks the whole
   * range down to the registry's deployment block.
   */
  async function readActiveGrant(aa: Hex): Promise<DelegationWire | null> {
    const event = getAbiItem({ abi: ANAFI_REGISTRY_ABI, name: "GrantActivated" }) as AbiEvent;
    const delegationManager = await readDelegationManagerAddress();

    /** Newest-first over one window's logs: the first grant the
     * `DelegationManager` does not report disabled wins. */
    async function newestEnabled(logs: { args: { delegationGrantHash: Hex; delegation: DelegationWire } }[]): Promise<DelegationWire | null> {
      for (const log of [...logs].reverse()) {
        const disabled = (await cfg.publicClient.readContract({
          address: delegationManager,
          abi: DELEGATION_MANAGER_ABI,
          functionName: "disabledDelegations",
          args: [log.args.delegationGrantHash],
        })) as boolean;
        if (!disabled) return log.args.delegation;
      }
      return null;
    }

    const scanWindow = (fromBlock: bigint, toBlock: bigint | "latest") =>
      cfg.publicClient.getLogs({
        address: cfg.addresses.anafiRegistry,
        event,
        args: { delegator: aa },
        fromBlock,
        toBlock,
      }) as Promise<{ args: { delegationGrantHash: Hex; delegation: DelegationWire } }[]>;

    if (!cfg.logScan) return newestEnabled(await scanWindow(0n, "latest"));

    const { fromBlock: floor, chunkBlocks } = cfg.logScan;
    let hi = await cfg.publicClient.getBlockNumber();
    while (hi >= floor) {
      const lo = hi - chunkBlocks + 1n > floor ? hi - chunkBlocks + 1n : floor;
      const logs = await scanWindow(lo, hi);
      if (logs.length > 0) {
        // Only this window's newest can be the wallet's newest, but "newest
        // enabled" may sit deeper: if everything here is disabled, keep
        // walking — an older window may hold the grant that is still live.
        const grant = await newestEnabled(logs);
        if (grant) return grant;
      }
      if (lo === floor) break;
      hi = lo - 1n;
    }
    return null;
  }

  /**
   * `AnafiDslRegistry.commitments(aa)` — the wallet's committed DSL hash and
   * version, or `null` when it has never committed (version 0).
   *
   * This is the whole of what the chain knows about a rule: the document itself
   * is confidential, so the hash is only useful next to a plaintext the caller
   * can hash and compare — its own, or one {@link recover} fetched back.
   */
  async function readDslCommitment(aa: Hex): Promise<OnChainDsl | null> {
    const [hash, version] = (await cfg.publicClient.readContract({
      address: cfg.addresses.dslRegistry,
      abi: ANAFI_DSL_REGISTRY_ABI,
      functionName: "commitments",
      args: [aa],
    })) as [Hex, bigint];
    // Version 0 is the registry's "never committed" state; the hash is zero
    // there too, but the counter is the field that says so unambiguously.
    return version === 0n ? null : { hash, version: Number(version) };
  }

  /**
   * Read the wallet's state back from the engine over the confidential
   * request/response channel, authorised by a SIWE signature, and refuse a
   * reply the attested engine did not sign.
   *
   * The one flow whose prompt is not EIP-712, and deliberately so: EIP-4361 is
   * what wallets render as a sign-in card, and this is a sign-in — it authorises
   * no on-chain action, it proves to the engine which EOA is asking. `domain`
   * must equal the engine's configured `siwe_client_domain`, which is the
   * origin of the *page* requesting the signature, never the engine's own
   * address; a mismatch is refused engine-side.
   *
   * The reply is sealed to a key only this request's HPKE context can export,
   * so the backend relays both legs without being able to read either — but
   * that proves the reply came from whoever holds the *encryption* secret, not
   * that the attested `engineSigKey` authored it, and the plaintext at stake
   * is the confidential rule the caller is about to be shown. So `engine_sig`
   * is checked against the key the registry publishes, over a digest that also
   * binds this request's nonce (see {@link assertRecoverResponseSignedByEngine}).
   */
  async function recover(params: { aa: Hex; eoa: Hex }): Promise<RecoveredUserState> {
    const { aa, eoa } = params;
    const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16))).slice(2);
    const issuedAt = new Date().toISOString();
    const domain = cfg.recoverDomain ?? window.location.host;
    const siweMessage = [
      `${domain} wants you to sign in with your Ethereum account:`,
      eoa,
      "",
      "Sign in to Anafi to recover your wallet state.",
      "",
      `URI: https://${domain}`,
      "Version: 1",
      `Chain ID: ${cfg.chainId}`,
      `Nonce: ${nonce}`,
      `Issued At: ${issuedAt}`,
    ].join("\n");

    const signature = await cfg.walletClient.signMessage({ account: eoa, message: siweMessage });
    const plaintext = new TextEncoder().encode(JSON.stringify({ siwe_message: siweMessage, signature }));
    const { sealed, secret } = await sealRequest(await readEngineEncKey(), CONFIDENTIAL_CALL_REQUEST_INFO, plaintext);

    const sealedResponse = (await postJson(`/api/wallets/${aa}/recover`, { sealed })) as SealedResponse;
    const opened = await openResponse(secret, sealedResponse);
    const payload = JSON.parse(new TextDecoder().decode(opened)) as RecoverResponsePayload;
    await assertRecoverResponseSignedByEngine({
      nonce,
      state: payload.state,
      engineSig: payload.engine_sig,
      engineSigKey: await readEngineSigKey(),
    });
    return payload.state;
  }

  async function provisionWallet(eoa: Hex): Promise<ProvisionWalletResult> {
    return (await postJson("/api/wallets/provision", { eoa })) as ProvisionWalletResult;
  }

  /** Seal a staged push — the bare lane's `0x00 ‖ salt ‖ yaml` frame — to the
   * engine's on-chain key, under this client's `(network, aa)` seal tag.
   *
   * `aa` is the account the document is being staged for. It goes into the HPKE
   * `info` ({@link dslSealInfo}) beside this client's chain, so the engine opens
   * this envelope only when the request it arrives in names that same account,
   * and only at a deployment on that chain — a captured push cannot be re-filed
   * under anyone else's, nor replayed at another chain's engine.
   *
   * No signature wrapper: the push is unauthenticated by design (§9.1 step 2).
   * The owner's authority over this document arrives later, as the account
   * signature over the operation that names its commitment — which is why the
   * old `personal_sign` prompt could be removed outright rather than merely
   * re-shaped. The engine offers a second, owner-authenticated lane for a wallet
   * whose bare basket someone else has filled; this SDK does not ask for it, so
   * every push it seals declares the bare lane.
   *
   * Seals through {@link sealRequest} rather than `seal`, which produces the
   * same envelope bytes under the same tag and additionally exports the key that
   * opens the engine's reply. Keep the returned `secret` across the stage call:
   * it is the only thing that turns `sealedWarnings` back into text, and it
   * cannot be recovered once dropped. */
  async function sealDsl(aa: Hex, yaml: string, salt: Hex): Promise<{ sealed: SealedEnvelope; secret: ResponseSecret }> {
    const enginePubkey = await readEngineEncKey();
    return sealRequest(enginePubkey, dslSealInfo(cfg.network, aa), dslStagePayload(salt, yaml));
  }

  /**
   * Open the engine's sanity findings from a stage response, under the secret
   * the matching {@link sealDsl} produced.
   *
   * Never throws: the findings are advisory, and the document is staged and
   * attested whatever they say. A commit must not fail because an advisory leg
   * did — so a reply that will not open is reported to the console and treated
   * as "no findings", which is what an older engine that sends none amounts to.
   */
  async function openDslWarnings(secret: ResponseSecret, sealedWarnings: SealedResponse | undefined): Promise<string[]> {
    if (!sealedWarnings) return [];
    try {
      const opened = await openResponse(secret, sealedWarnings);
      return (JSON.parse(new TextDecoder().decode(opened)) as { messages?: string[] }).messages ?? [];
    } catch (err) {
      console.error("anafi-sdk: could not open the engine's DSL sanity findings", err);
      return [];
    }
  }

  /**
   * Check the engine's echo before anything is signed: the commitment must
   * equal the client's own `keccak256(salt ‖ yaml)`, and the attestation
   * deadline must be usable.
   *
   * This is what keeps the relay a relay. The backend never opens the envelope,
   * so the only thing standing between a substituted document and the user's
   * signature is that this derivation is done locally and compared.
   */
  function verifyDslEcho(label: string, echoed: Hex, validUntil: number, salt: Hex, yaml: string): void {
    const expected = dslCommitment(salt, yaml);
    if (echoed.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(`${label}: commitment mismatch — engine echoed ${echoed}, locally computed ${expected}`);
    }
    const now = Math.floor(Date.now() / 1000);
    if (validUntil <= now) {
      throw new Error(`${label}: attestation already expired (validUntil ${validUntil}, now ${now})`);
    }
    if (validUntil > now + REASONABLE_ATTESTATION_WINDOW_SECS) {
      throw new Error(`${label}: attestation validUntil ${validUntil} is further out than a reasonable window (now ${now} + ${REASONABLE_ATTESTATION_WINDOW_SECS}s)`);
    }
  }

  /** Sign the delegation grant, the one prompt that is not an operation. */
  async function signGrant(aa: Hex, perTxMax: bigint, salt: bigint): Promise<DelegationWire> {
    // Read once and reuse: both the root authority and the manager's domain
    // hang off the same immutable address, so re-reading it would be two
    // wasted round trips.
    const delegationManager = await readDelegationManagerAddress();
    const [authority, domain] = await Promise.all([readRootAuthority(delegationManager), readDelegationManagerDomain(delegationManager)]);
    const delegation = buildDelegation({
      delegate: cfg.addresses.anafiRegistry,
      delegator: aa,
      authority,
      caveatEnforcer: cfg.addresses.caveatEnforcer,
      perTxMax,
      approveSpenderAllowlist: cfg.approveSpenderAllowlist,
      salt,
    });
    const signature = await cfg.walletClient.signTypedData(delegationTypedData(delegation, domain));
    return { ...delegation, signature };
  }

  /**
   * The shared tail of every flow: hand the client-built op to `.../sponsor`,
   * confirm the sponsor changed nothing it was not entitled to, account-sign
   * the result, and relay it through `.../submit`.
   *
   * `domain` is a parameter because onboarding cannot read one — see
   * {@link predeployWalletDomain}.
   */
  async function sponsorSignSubmit(route: string, eoa: Hex, unsignedOp: UserOpV07, domain: WalletDomain, onUserOpStep?: () => void): Promise<unknown> {
    const sponsored = (await postJson(`${route}/sponsor`, { userEoa: eoa, unsignedOp })) as { userOp: UserOpV07; validUntil: number };
    assertSponsoredUnchanged(unsignedOp, sponsored.userOp, cfg.addresses.paymaster);

    onUserOpStep?.();
    const signature = await cfg.walletClient.signTypedData(userOpTypedData(sponsored.userOp, domain, cfg.addresses.entryPoint));

    return postJson(`${route}/submit`, { userOp: { ...sponsored.userOp, signature } });
  }

  /**
   * The whole of onboarding: two prompts and one transaction — whether or not
   * the wallet exists yet.
   *
   * The grant is signed first and travels in the clear — it is published on
   * chain by the very operation being assembled, so there is nothing to seal
   * and no engine attestation to wait for. Only the DSL is staged (the bare
   * `{ sealed }` body every DSL stage takes; the delegation never reaches the
   * backend at all), and the single operation then activates that first grant
   * and commits that first DSL atomically, under one account signature. On a
   * fresh wallet the same operation also deploys it (`initCode`), and the
   * account signature is computed against a *constructed* domain — the one
   * place in this SDK where a domain is not read from chain, because the
   * wallet is deployed by the operation it is signing. A deployed wallet
   * holding no live grant (revoked, or separately provisioned) takes the same
   * batch with the `initCode` omitted and its domain read from chain: same two
   * prompts, same one transaction, same atomicity.
   *
   * The one flow that costs more is a wallet that already holds a **live**
   * grant — reachable only as the recovery from this flow's own residual
   * failure (see below). There a single-call `activateGrant` would be refused
   * on chain, because the registry will not record a successor while the grant
   * it recorded is still enabled — so the flow rotates the live grant through
   * the atomic `switchGrantOp` handover instead, then commits the rule
   * separately: three prompts (the extra one reported as the `"commit"` step)
   * and two transactions. That pair gives up the batch's atomicity by
   * construction: a commit that fails after the handover landed leaves the new
   * grant live with the previous rule, reported as `inner_reverted`, and
   * re-running the flow (which rotates again) is the recovery.
   */
  async function onboard(params: OnboardParams): Promise<{ aa: Hex; delegation: DelegationWire; result: OnboardSubmitResult }> {
    const { eoa, yaml, salt, perTxMax, grantSalt, onStep } = params;
    const aa = await predictWallet(eoa);
    const deployed = await isWalletDeployed(aa);

    if (deployed) {
      // Read the live grant rather than assume there is none — see the doc
      // comment's second paragraph for why activating over one unnamed would
      // leave two grants enabled at once.
      const predecessor = await readActiveGrant(aa);
      if (predecessor) {
        const { delegation, result: activation } = await activateGrant({ aa, eoa, perTxMax, salt: grantSalt, predecessor, onStep });
        if (activation.outcome !== "activated") {
          // No findings: the grant failed before any document was staged, so
          // the engine was never asked to look at one.
          return {
            aa,
            delegation,
            result: { txHash: activation.txHash, outcome: "inner_reverted", revertReason: activation.revertReason, warnings: [] },
          };
        }
        const commit = await commitDsl({ aa, eoa, yaml, salt, onStep: () => safeOnStep(onStep, "commit") });
        if (commit.kind !== "committed") {
          return {
            aa,
            delegation,
            result: { txHash: commit.txHash, outcome: "inner_reverted", revertReason: commit.revertReason, warnings: commit.warnings },
          };
        }
        return {
          aa,
          delegation,
          result: {
            txHash: commit.txHash,
            outcome: "onboarded",
            delegationGrantHash: activation.delegationGrantHash,
            dslCommitment: dslCommitment(salt, yaml),
            warnings: commit.warnings,
          },
        };
      }
    }

    safeOnStep(onStep, "grant");
    const delegation = await signGrant(aa, perTxMax, grantSalt);

    const { sealed, secret } = await sealDsl(aa, yaml, salt);
    const staged = (await postJson(`/api/wallets/${aa}/onboard/stage`, { sealed }, secret)) as {
      commitment: Hex;
      engineSig: Hex;
      dslVersion: number;
      attestationValidUntil: number;
      sealedWarnings?: SealedResponse;
    };
    verifyDslEcho("onboard", staged.commitment, staged.attestationValidUntil, salt, yaml);
    const warnings = await openDslWarnings(secret, staged.sealedWarnings);

    const unsignedOp = onboardOp({
      aa,
      nonce: await readNonce(aa),
      deploy: deployed ? undefined : { walletFactory: cfg.addresses.walletFactory, userEoa: eoa },
      anafiRegistry: cfg.addresses.anafiRegistry,
      dslRegistry: cfg.addresses.dslRegistry,
      paymaster: cfg.addresses.paymaster,
      delegation,
      dslCommitment: staged.commitment,
      dslValidUntil: BigInt(staged.attestationValidUntil),
      dslEngineSig: staged.engineSig,
    });

    // A deployed wallet answers `eip712Domain()` itself; only the deploying
    // op has nothing on chain to read and constructs the domain instead.
    const domain = deployed ? await readWalletDomain(aa) : predeployWalletDomain(aa, cfg.chainId);
    const result = (await sponsorSignSubmit(`/api/wallets/${aa}/onboard`, eoa, unsignedOp, domain, () =>
      safeOnStep(onStep, "userop"),
    )) as OnboardSubmitResult;
    return { aa, delegation, result: { ...result, warnings } };
  }

  /** A steady-state rule change: stage the new document, then one signature
   * over the operation that commits its hash. */
  async function commitDsl(params: CommitDslParams): Promise<DslCommitSubmitResult> {
    const { aa, eoa, yaml, salt, onStep } = params;

    const { sealed, secret } = await sealDsl(aa, yaml, salt);
    const staged = (await postJson(`/api/wallets/${aa}/dsl/commit/stage`, { sealed }, secret)) as {
      commitment: Hex;
      engineSig: Hex;
      dslVersion: number;
      attestationValidUntil: number;
      sealedWarnings?: SealedResponse;
    };
    verifyDslEcho("commitDsl", staged.commitment, staged.attestationValidUntil, salt, yaml);
    const warnings = await openDslWarnings(secret, staged.sealedWarnings);

    const unsignedOp = commitOp({
      aa,
      nonce: await readNonce(aa),
      dslRegistry: cfg.addresses.dslRegistry,
      paymaster: cfg.addresses.paymaster,
      commitment: staged.commitment,
      validUntil: BigInt(staged.attestationValidUntil),
      engineSig: staged.engineSig,
    });

    const submitted = (await sponsorSignSubmit(`/api/wallets/${aa}/dsl/commit`, eoa, unsignedOp, await readWalletDomain(aa), () =>
      safeOnStep(onStep, "userop"),
    )) as DslCommitSubmitResult;
    return { ...submitted, warnings };
  }

  /**
   * Activate a grant on a wallet that already exists — the re-arm after a
   * revoke, or a raise of the cap. Two prompts, one transaction, and no engine
   * hop at all: the engine learns this grant by folding the event the
   * transaction emits.
   *
   * Pass `predecessor` when the wallet already has a live grant and this one
   * replaces it; the operation then becomes the atomic disable-then-activate
   * handover rather than a second grant left running alongside the first.
   */
  async function activateGrant(params: ActivateGrantParams): Promise<{ delegation: DelegationWire; result: GrantActivationSubmitResult }> {
    const { aa, eoa, perTxMax, salt, predecessor, onStep } = params;

    safeOnStep(onStep, "grant");
    const delegation = await signGrant(aa, perTxMax, salt);

    const nonce = await readNonce(aa);
    const unsignedOp = predecessor
      ? switchGrantOp({
          aa,
          nonce,
          anafiRegistry: cfg.addresses.anafiRegistry,
          paymaster: cfg.addresses.paymaster,
          oldDelegation: predecessor,
          newDelegation: delegation,
        })
      : activateGrantOp({
          aa,
          nonce,
          anafiRegistry: cfg.addresses.anafiRegistry,
          paymaster: cfg.addresses.paymaster,
          delegation,
        });

    const result = (await sponsorSignSubmit(`/api/wallets/${aa}/grant/activate`, eoa, unsignedOp, await readWalletDomain(aa), () =>
      safeOnStep(onStep, "userop"),
    )) as GrantActivationSubmitResult;
    return { delegation, result };
  }

  /** Revoke by struct, not by hash — `disableDelegation` takes the whole signed
   * grant, which is why callers must keep it after activation. */
  async function revokeGrant(params: RevokeGrantParams): Promise<GrantRevocationSubmitResult> {
    const { aa, eoa, delegation } = params;
    const unsignedOp = revokeOp({ aa, nonce: await readNonce(aa), paymaster: cfg.addresses.paymaster, delegation });
    return (await sponsorSignSubmit(`/api/wallets/${aa}/grant/revoke`, eoa, unsignedOp, await readWalletDomain(aa))) as GrantRevocationSubmitResult;
  }

  /** A one-off transfer out of the wallet. No engine involvement and no
   * attestation — the backend only decides whether to pay for the gas. */
  async function sendFromWallet(params: SendParams): Promise<SendSubmitResult> {
    const { aa, eoa, recipient, amount, token } = params;
    const unsignedOp = sendOp({
      aa,
      nonce: await readNonce(aa),
      paymaster: cfg.addresses.paymaster,
      target: token ?? recipient,
      value: token ? 0n : amount,
      inner: token ? erc20TransferCalldata(recipient, amount) : "0x",
    });
    return (await sponsorSignSubmit(`/api/wallets/${aa}/send`, eoa, unsignedOp, await readWalletDomain(aa))) as SendSubmitResult;
  }

  async function getActivityForWallet(aa: Hex): Promise<ActivityItem[]> {
    return getActivity(cfg.backendUrl, aa, fetchImpl);
  }

  /** The Safe leg's contracts, or a refusal naming what this deployment does
   * not serve. */
  function requireSafeAddresses(): SafeLegAddresses {
    if (!cfg.addresses.safe) {
      throw new Error("this deployment does not serve the Safe leg: `addresses.safe` names no AnafiSafeModule or MultiSend");
    }
    return cfg.addresses.safe;
  }

  async function discoverAccounts(eoa: Hex): Promise<DiscoverAccountsResponse> {
    return fetchAccountSuggestions(cfg.backendUrl, eoa, fetchImpl);
  }

  /** The Safe's own transaction counter, which every owner signature is bound
   * to and which one landed transaction invalidates. */
  async function readSafeNonce(safe: Hex): Promise<bigint> {
    return (await cfg.publicClient.readContract({ address: safe, abi: SAFE_ABI, functionName: "nonce" })) as bigint;
  }

  async function readSafeModuleGrant(safe: Hex): Promise<SafeModuleGrant> {
    const { anafiSafeModule } = requireSafeAddresses();
    const [enabled, avatar] = (await cfg.publicClient.readContract({
      address: anafiSafeModule,
      abi: ANAFI_SAFE_MODULE_ABI,
      functionName: "grants",
      args: [safe],
    })) as [boolean, Hex];
    return { enabled, avatar };
  }

  /**
   * Sign `tx` as an owner and hand it to the backend's sponsored relay.
   *
   * The backend adds no authority and cannot: the Safe checks the owners'
   * signatures itself. What it decides is whether it will *pay*, which is why
   * only the module's own enable and disable calls travel this way.
   */
  async function sponsorSafeExec(safe: Hex, tx: SafeTransaction): Promise<SponsoredSafeExecResult> {
    const signature = await cfg.walletClient.signTypedData(safeTxTypedData(safe, cfg.chainId, tx));
    return (await postJson("/api/safe/sponsor_exec", {
      network: cfg.network,
      account: safe,
      execTransactionCalldata: execTransactionCalldata(tx, signature),
    })) as SponsoredSafeExecResult;
  }

  async function enableSafeModule(params: { safe: Hex; avatar?: Hex }): Promise<SponsoredSafeExecResult> {
    const { anafiSafeModule, multiSend } = requireSafeAddresses();
    const legs = safeModuleGrantLegs(params.safe, anafiSafeModule, params.avatar ?? zeroAddress);
    return sponsorSafeExec(params.safe, buildSafeBatchTransaction(multiSend, legs, await readSafeNonce(params.safe)));
  }

  /**
   * End the grant, clearing it at the module and removing it from the Safe's
   * module door in one owner-signed batch.
   *
   * `disableModule` takes the module's *predecessor* in the Safe's linked
   * list, which is a position rather than a property, so the list is read
   * rather than assumed. A module the list does not hold is refused here: the
   * batch would revert on chain, and "already not enabled" is a state worth
   * naming rather than a transaction worth spending.
   */
  async function disableSafeModule(params: { safe: Hex }): Promise<SponsoredSafeExecResult> {
    const { anafiSafeModule, multiSend } = requireSafeAddresses();
    const prevModule = previousSafeModule(await readSafeModules(params.safe), anafiSafeModule);
    if (!prevModule) {
      throw new Error(`${params.safe} does not have Anafi's module enabled, so there is nothing to disable`);
    }
    const legs = safeModuleRevocationLegs(params.safe, anafiSafeModule, prevModule);
    return sponsorSafeExec(params.safe, buildSafeBatchTransaction(multiSend, legs, await readSafeNonce(params.safe)));
  }

  /**
   * The Safe's enabled modules, newest first, walked to the end of its linked
   * list.
   *
   * Paged because `getModulesPaginated` is, and accumulated across pages
   * rather than judged page by page: the predecessor of a page's first entry
   * is the previous page's last, so a per-page answer would name the list's
   * sentinel for a module that is not first at all.
   */
  async function readSafeModules(safe: Hex): Promise<Hex[]> {
    const modules: Hex[] = [];
    let cursor: Hex = SAFE_MODULE_LIST_SENTINEL;
    for (let page = 0; page < SAFE_MODULE_PAGE_LIMIT; page += 1) {
      const [entries, next] = (await cfg.publicClient.readContract({
        address: safe,
        abi: SAFE_ABI,
        functionName: "getModulesPaginated",
        args: [cursor, SAFE_MODULE_PAGE_SIZE],
      })) as [Hex[], Hex];
      modules.push(...entries);
      // Safe ends the walk at the list's sentinel, and at the zero address
      // when the page ran out exactly.
      if (entries.length === 0 || next === SAFE_MODULE_LIST_SENTINEL || next === zeroAddress) return modules;
      cursor = next;
    }
    return modules;
  }

  /**
   * Commit a rule for a Safe through its own owner door.
   *
   * Staging is the same relay every wallet uses — the document is sealed to
   * the engine and the backend forwards it unopened — and the difference is
   * only what carries the commitment on chain: an `execTransaction` the owner
   * signs and submits, self-funded, because committing is not a call the
   * deployment's payment policy funds.
   */
  async function commitDslFromSafe(params: CommitDslFromSafeParams): Promise<DslCommitSubmitResult> {
    const { safe, yaml, salt, submit } = params;
    const { sealed, secret } = await sealDsl(safe, yaml, salt);
    const staged = (await postJson(`/api/wallets/${safe}/dsl/commit/stage`, { sealed })) as {
      commitment: Hex;
      engineSig: Hex;
      dslVersion: number;
      attestationValidUntil: number;
      sealedWarnings?: SealedResponse;
    };
    verifyDslEcho("commitDslFromSafe", staged.commitment, staged.attestationValidUntil, salt, yaml);
    const warnings = await openDslWarnings(secret, staged.sealedWarnings);

    const commitCalldata = encodeFunctionData({
      abi: ANAFI_DSL_REGISTRY_ABI,
      functionName: "commitDsl",
      args: [staged.commitment, BigInt(staged.attestationValidUntil), staged.engineSig],
    });
    const tx = buildSafeCallTransaction(cfg.addresses.dslRegistry, commitCalldata, await readSafeNonce(safe));
    const signature = await cfg.walletClient.signTypedData(safeTxTypedData(safe, cfg.chainId, tx));
    const txHash = await submit({ to: safe, data: execTransactionCalldata(tx, signature) });
    return { txHash, kind: "committed", warnings };
  }

  return {
    readEngineEncKey,
    predictWallet,
    isWalletDeployed,
    provisionWallet,
    readDslCommitment,
    recover,
    readActiveGrant,
    onboard,
    commitDsl,
    activateGrant,
    revokeGrant,
    send: sendFromWallet,
    getActivity: getActivityForWallet,
    discoverAccounts,
    readSafeModuleGrant,
    enableSafeModule,
    disableSafeModule,
    commitDslFromSafe,
  };
}
