import { bytesToHex, decodeAbiParameters, decodeFunctionData, parseAbiParameters } from "viem";
import { describe, expect, it, vi } from "vitest";
import vectors from "./vectors.json";
import { ANAFI_REGISTRY_ABI, MULTISIG_DELEGATOR_ABI } from "../src/abi";
import { ACTIVITY_REQUEST_TIMEOUT_MS } from "../src/activity";
import { sealRequest } from "../src/channel";
import { createAnafiClient } from "../src/client";
import { dslCommitment } from "../src/dsl";
import { buildDelegation, delegationGrantHash, type DelegationWire } from "../src/grant";
import { dslSealInfo, suite, type SealedEnvelope } from "../src/seal";
import { NETWORK_CHAIN_IDS, type Network } from "../src/types";
import type { UserOpV07 } from "../src/userop";
import type { Hex } from "../src/types";

const AA = `0x${"aa".repeat(20)}` as `0x${string}`;
const EOA = `0x${"ee".repeat(20)}` as `0x${string}`;
const ANAFI_REGISTRY = `0x${"11".repeat(20)}` as `0x${string}`;
const CAVEAT_ENFORCER = `0x${"22".repeat(20)}` as `0x${string}`;
const ENTRY_POINT = `0x${"33".repeat(20)}` as `0x${string}`;
const DELEGATION_MANAGER = `0x${"44".repeat(20)}` as `0x${string}`;
const DSL_REGISTRY = `0x${"55".repeat(20)}` as `0x${string}`;
const WALLET_FACTORY = `0x${"66".repeat(20)}` as `0x${string}`;
const PAYMASTER = `0x${"77".repeat(20)}` as `0x${string}`;
// The Delegation Framework's real `DelegationManager.ROOT_AUTHORITY()` — 32
// bytes of `0xff`, not zero (`DelegationManager.sol:38`). Used both as the
// mocked on-chain read's return value and to build the test's own expected
// `DelegationWire`, so the two never accidentally agree on the wrong sentinel.
const ROOT_AUTHORITY = `0x${"ff".repeat(32)}` as `0x${string}`;

/** A shape-valid 65-byte signature. The wallet stub has to return real hex,
 * not a placeholder: the grant it signs is ABI-encoded into the operation's
 * calldata, and a test that decodes that calldata back would choke on
 * something that is not bytes. */
const FAKE_SIG = `0x${"ab".repeat(65)}` as `0x${string}`;
/** Likewise for the engine's attestation, which rides inside `commitDsl`'s own
 * calldata. */
const FAKE_ENGINE_SIG = `0x${"ef".repeat(65)}` as `0x${string}`;

/** The grant each leg of a switch batch carries, by hash: `[disabled,
 * activated]`. The activation no longer names the grant it supersedes — the
 * registry reads that out of its own record — so what a handover has to prove
 * is that the batch disables the grant that record holds. */
function switchBatchGrantHashes(executionCalldata: `0x${string}`): [Hex, Hex] {
  const [legs] = decodeAbiParameters(parseAbiParameters("(address target, uint256 value, bytes callData)[]"), executionCalldata);
  const disable = decodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, data: legs[0].callData });
  const activate = decodeFunctionData({ abi: ANAFI_REGISTRY_ABI, data: legs[1].callData });
  expect(disable.functionName).toBe("disableDelegation");
  expect(activate.functionName).toBe("activateGrant");
  return [delegationGrantHash(disable.args[0] as DelegationWire), delegationGrantHash(activate.args[0] as DelegationWire)];
}

const SALT = `0x${"11".repeat(32)}` as `0x${string}`;
const YAML = "rules: {}";

/** A deadline the client's attestation-window check accepts: in the future,
 * inside the one-hour sanity bound. */
function freshValidUntil(): number {
  return Math.floor(Date.now() / 1000) + 600;
}

const WALLET_DOMAIN_TUPLE = (verifyingContract: `0x${string}`) =>
  [`0x0f`, "MultiSigDeleGator", "1", 31337n, verifyingContract, `0x${"00".repeat(32)}`, []] as const;
const DM_DOMAIN_TUPLE = [`0x0f`, "DelegationManager", "1", 31337n, DELEGATION_MANAGER, `0x${"00".repeat(32)}`, []] as const;

/** A `readContract`/`getCode`/`getLogs` stub that dispatches on
 * `functionName`/`address` — every flow reads several distinct values (engine
 * key, both domains, the root authority, the EntryPoint nonce, the predicted
 * wallet address), the deployment probe reads code, and the grant lookup reads
 * logs.
 *
 * `deployed` decides both whether the AA wallet has code — which is how
 * `isWalletDeployed` answers — and whether it answers `eip712Domain()` at all,
 * since an undeployed address reverts that call; getting either wrong here
 * would silently test the other flow. `activeGrantLogs` are returned
 * newest-last, as a chain would.
 */
function makeDispatchingPublicClient(
  opts: { deployed?: boolean; activeGrantLogs?: { hash: `0x${string}`; delegation: unknown }[]; disabled?: `0x${string}`[] } = {},
) {
  const { deployed = false, activeGrantLogs = [], disabled = [] } = opts;
  return {
    readContract: vi.fn(async ({ address, functionName, args }: { address: string; functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "engineEncKey") return "0x" + "11".repeat(32);
      if (functionName === "delegationManager") return DELEGATION_MANAGER;
      if (functionName === "ROOT_AUTHORITY") return ROOT_AUTHORITY;
      if (functionName === "getNonce") return 0n;
      if (functionName === "getAddress") return AA;
      if (functionName === "disabledDelegations") return disabled.includes(args?.[0] as `0x${string}`);
      if (functionName === "eip712Domain") {
        if (address === DELEGATION_MANAGER) return DM_DOMAIN_TUPLE;
        if (!deployed) throw new Error('returned no data ("0x")');
        return WALLET_DOMAIN_TUPLE(address as `0x${string}`);
      }
      throw new Error(`unexpected readContract call: ${address}.${functionName}`);
    }),
    // viem reports an address with no code as `undefined` rather than `"0x"`,
    // which is the shape the probe reads.
    getCode: vi.fn(async () => (deployed ? (`0x${"60".repeat(8)}` as `0x${string}`) : undefined)),
    getLogs: vi.fn(async () => activeGrantLogs.map((l) => ({ args: { delegationGrantHash: l.hash, delegation: l.delegation } }))),
    getBlockNumber: vi.fn(async () => 100n),
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body));
}

type RouteHandler = unknown | ((body: Record<string, unknown>) => unknown);

/** A `fetch` stub dispatching on the request URL's suffix, since every flow now
 * hits three distinct routes. A route may be a literal body or a function of
 * the request body — `.../sponsor` needs the latter, because its whole job is
 * to hand back the op it was given. */
function makeRoutedFetch(routes: Record<string, RouteHandler>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const hit = Object.entries(routes).find(([suffix]) => url.endsWith(suffix));
    if (!hit) throw new Error(`unrouted fetch: ${url}`);
    const [, handler] = hit;
    if (typeof handler !== "function") return jsonResponse(handler);
    const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    return jsonResponse((handler as (b: Record<string, unknown>) => unknown)(body));
  });
}

/** The honest sponsor: fills `paymasterData` and changes nothing else, which is
 * exactly what `assertSponsoredUnchanged` demands. */
function honestSponsor(body: Record<string, unknown>) {
  const op = body.unsignedOp as UserOpV07;
  return { userOp: { ...op, paymasterData: `0x${"cd".repeat(20)}` }, validUntil: freshValidUntil() };
}

function makeClient(fetchMock: ReturnType<typeof vi.fn>, walletClient: unknown, publicClient: unknown, logScan?: { fromBlock: bigint; chunkBlocks: bigint }) {
  return createAnafiClient({
    backendUrl: "http://backend",
    chainId: 31337,
    network: "anvil",
    logScan,
    addresses: {
      anafiRegistry: ANAFI_REGISTRY,
      dslRegistry: DSL_REGISTRY,
      walletFactory: WALLET_FACTORY,
      caveatEnforcer: CAVEAT_ENFORCER,
      entryPoint: ENTRY_POINT,
      paymaster: PAYMASTER,
    },
    publicClient: publicClient as never,
    walletClient: walletClient as never,
    fetchImpl: fetchMock as never,
  });
}

function recordingWallet() {
  return { signTypedData: vi.fn().mockResolvedValue(FAKE_SIG) };
}

describe("commitDsl", () => {
  function stagedEcho(overrides: Record<string, unknown> = {}) {
    return { commitment: dslCommitment(SALT, YAML), engineSig: FAKE_ENGINE_SIG, dslVersion: 2, attestationValidUntil: freshValidUntil(), ...overrides };
  }

  it("is one signature — the op, and nothing else", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const walletClient = recordingWallet();
    const steps: string[] = [];
    const fetchMock = makeRoutedFetch({
      "/dsl/commit/stage": stagedEcho(),
      "/dsl/commit/sponsor": honestSponsor,
      "/dsl/commit/submit": { txHash: "0xtx", kind: "committed" },
    });
    const anafi = makeClient(fetchMock, walletClient, publicClient);

    const result = await anafi.commitDsl({ aa: AA, eoa: EOA, yaml: YAML, salt: SALT, onStep: (s) => steps.push(s) });

    // `warnings` is empty rather than absent: this stage echo carries no
    // `sealedWarnings`, which is what an engine with nothing to report — or one
    // predating the reply leg — looks like from here.
    expect(result).toEqual({ txHash: "0xtx", kind: "committed", warnings: [] });
    expect(steps).toEqual(["userop"]);
    expect(walletClient.signTypedData).toHaveBeenCalledTimes(1);
    expect(walletClient.signTypedData.mock.calls[0][0].domain.name).toBe("MultiSigDeleGator");
  });

  it("verifies the engine's echoed commitment before signing anything", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const walletClient = recordingWallet();
    const fetchMock = makeRoutedFetch({ "/dsl/commit/stage": stagedEcho({ commitment: `0x${"99".repeat(32)}` }) });
    const anafi = makeClient(fetchMock, walletClient, publicClient);

    await expect(anafi.commitDsl({ aa: AA, eoa: EOA, yaml: YAML, salt: SALT })).rejects.toThrow(/commitment mismatch/);
    // The whole point of the check: no wallet prompt, and no sponsor request
    // either — the flow stops at the echo.
    expect(walletClient.signTypedData).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses an already-expired attestation rather than signing an op that cannot land", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const walletClient = recordingWallet();
    const fetchMock = makeRoutedFetch({ "/dsl/commit/stage": stagedEcho({ attestationValidUntil: Math.floor(Date.now() / 1000) - 1 }) });
    const anafi = makeClient(fetchMock, walletClient, publicClient);

    await expect(anafi.commitDsl({ aa: AA, eoa: EOA, yaml: YAML, salt: SALT })).rejects.toThrow(/already expired/);
    expect(walletClient.signTypedData).not.toHaveBeenCalled();
  });

  it("stages only the sealed envelope — the client builds the op, the backend does not", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const fetchMock = makeRoutedFetch({
      "/dsl/commit/stage": stagedEcho(),
      "/dsl/commit/sponsor": honestSponsor,
      "/dsl/commit/submit": { txHash: "0xtx", kind: "committed" },
    });
    const anafi = makeClient(fetchMock, recordingWallet(), publicClient);

    await anafi.commitDsl({ aa: AA, eoa: EOA, yaml: YAML, salt: SALT });

    const stageBody = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);
    expect(Object.keys(stageBody)).toEqual(["sealed"]);
    expect(Array.isArray(stageBody.sealed.kem_pk)).toBe(true);
    expect(Array.isArray(stageBody.sealed.ct)).toBe(true);

    // The op reaching `/sponsor` is the client's own, and it names the
    // paymaster it will later check the response against.
    const sponsorBody = JSON.parse((fetchMock.mock.calls[1][1] as { body: string }).body);
    expect(sponsorBody.userEoa).toBe(EOA);
    expect(sponsorBody.unsignedOp.sender).toBe(AA);
    expect(sponsorBody.unsignedOp.paymaster).toBe(PAYMASTER);
    expect(sponsorBody.unsignedOp.signature).toBe("0x");
  });

  it("refuses to sign an op the sponsor altered", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const walletClient = recordingWallet();
    const fetchMock = makeRoutedFetch({
      "/dsl/commit/stage": stagedEcho(),
      "/dsl/commit/sponsor": (body: Record<string, unknown>) => {
        const op = body.unsignedOp as UserOpV07;
        // A substituted call — the exact attack the check exists for.
        return { userOp: { ...op, callData: "0xdeadbeef", paymasterData: "0xcd" }, validUntil: freshValidUntil() };
      },
    });
    const anafi = makeClient(fetchMock, walletClient, publicClient);

    await expect(anafi.commitDsl({ aa: AA, eoa: EOA, yaml: YAML, salt: SALT })).rejects.toThrow(/sponsor changed `callData`/);
    expect(walletClient.signTypedData).not.toHaveBeenCalled();
  });

  it("refuses an op payable by some other paymaster", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const walletClient = recordingWallet();
    const fetchMock = makeRoutedFetch({
      "/dsl/commit/stage": stagedEcho(),
      "/dsl/commit/sponsor": (body: Record<string, unknown>) => ({
        userOp: { ...(body.unsignedOp as UserOpV07), paymaster: `0x${"99".repeat(20)}` },
        validUntil: freshValidUntil(),
      }),
    });
    const anafi = makeClient(fetchMock, walletClient, publicClient);

    await expect(anafi.commitDsl({ aa: AA, eoa: EOA, yaml: YAML, salt: SALT })).rejects.toThrow(/not the expected paymaster/);
    expect(walletClient.signTypedData).not.toHaveBeenCalled();
  });
});

describe("onboard", () => {
  // The unified stage echo — `/onboard/stage` is literally the DSL-commit
  // stage handler on the backend, so the body and echo are `commitDsl`'s own.
  function stagedOnboardEcho(overrides: Record<string, unknown> = {}) {
    return {
      commitment: dslCommitment(SALT, YAML),
      dslVersion: 1,
      engineSig: FAKE_ENGINE_SIG,
      attestationValidUntil: freshValidUntil(),
      ...overrides,
    };
  }

  function onboardRoutes(stageOverrides: Record<string, unknown> = {}) {
    return {
      "/onboard/stage": stagedOnboardEcho(stageOverrides),
      "/onboard/sponsor": honestSponsor,
      // `outcome`, not `kind` — `SubmitOnboardResp` flattens an enum tagged
      // `outcome`, the same as grant activation and unlike commit/revoke/send.
      "/onboard/submit": { txHash: "0xtx", outcome: "onboarded", delegationGrantHash: `0x${"ab".repeat(32)}`, dslCommitment: dslCommitment(SALT, YAML), dslVersion: 1 },
    };
  }

  it("is two signatures — the grant, then the one batched operation", async () => {
    const publicClient = makeDispatchingPublicClient();
    const order: string[] = [];
    const walletClient = {
      signTypedData: vi.fn(async (data: { domain: { name: string } }) => {
        order.push(`sign:${data.domain.name}`);
        return FAKE_SIG;
      }),
    };
    const fetchMock = makeRoutedFetch(onboardRoutes());
    const anafi = makeClient(fetchMock, walletClient, publicClient);

    const { aa, result } = await anafi.onboard({
      eoa: EOA,
      yaml: YAML,
      salt: SALT,
      perTxMax: 60_000_000n,
      grantSalt: 7n,
      onStep: (s) => order.push(`step:${s}`),
    });

    expect(aa).toBe(AA);
    expect(result.outcome).toBe("onboarded");
    // Each step is reported immediately before the signature it names, and
    // the grant is signed under the DelegationManager's domain while the op is
    // signed under the wallet's.
    expect(order).toEqual(["step:grant", "sign:DelegationManager", "step:userop", "sign:MultiSigDeleGator"]);
  });

  it("signs the op under a constructed wallet domain — there is no deployed wallet to read one from", async () => {
    const publicClient = makeDispatchingPublicClient();
    const walletClient = recordingWallet();
    const fetchMock = makeRoutedFetch(onboardRoutes());
    const anafi = makeClient(fetchMock, walletClient, publicClient);

    await anafi.onboard({ eoa: EOA, yaml: YAML, salt: SALT, perTxMax: 1n, grantSalt: 1n });

    const opCall = walletClient.signTypedData.mock.calls[1][0];
    // Constructed from the predicted address, not read: the only call to the
    // wallet's own `eip712Domain()` is the deployment probe, and it reverted.
    expect(opCall.domain).toEqual({ name: "MultiSigDeleGator", version: "1", chainId: 31337, verifyingContract: AA });
  });

  it("re-arms a deployed, grant-less wallet at the same two prompts — the batch just drops the deploy", async () => {
    // A wallet with code but no live grant (a revoke, or a separate provision)
    // takes the same onboard batch as a fresh one, minus the `initCode`: still
    // one operation, still two prompts.
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const steps: string[] = [];
    const walletClient = recordingWallet();
    const fetchMock = makeRoutedFetch(onboardRoutes());
    const anafi = makeClient(fetchMock, walletClient, publicClient);

    const { result } = await anafi.onboard({ eoa: EOA, yaml: YAML, salt: SALT, perTxMax: 1n, grantSalt: 1n, onStep: (s) => steps.push(s) });

    expect(result.outcome).toBe("onboarded");
    expect(steps).toEqual(["grant", "userop"]);
    expect(walletClient.signTypedData).toHaveBeenCalledTimes(2);
    // The op carries no deploy, and the account signature is computed against
    // the domain the deployed wallet reported, not a constructed one.
    const sponsorBody = JSON.parse((fetchMock.mock.calls[1][1] as { body: string }).body);
    const op = sponsorBody.unsignedOp as UserOpV07;
    expect(op.factory).toBeUndefined();
    expect(op.factoryData).toBeUndefined();
    const opCall = walletClient.signTypedData.mock.calls[1][0] as { domain: { verifyingContract: string } };
    expect(opCall.domain.verifyingContract).toBe(AA);
  });

  it("rotates a live grant as the predecessor, so retrying a half-landed re-arm is a handover", async () => {
    // A wallet holding a live grant is only reachable here as the recovery
    // from the rotation pair's own failure: the commit reverting after the
    // handover landed. A single-call activation there would be refused on
    // chain, because the registry will not record a successor while the grant
    // it recorded is still enabled — so the flow has to rotate rather than
    // re-activate, and this is what proves it does. The live grant's salt
    // differs from the one this onboard passes, as a real re-arm's does: the
    // webapp draws a fresh salt per attempt, and a handover to the very same
    // grant would disable and then re-activate one hash, which the registry
    // refuses as already disabled.
    const predecessor = {
      ...buildDelegation({ delegate: ANAFI_REGISTRY, delegator: AA, authority: ROOT_AUTHORITY, caveatEnforcer: CAVEAT_ENFORCER, perTxMax: 1n, salt: 2n }),
      signature: FAKE_SIG,
    };
    const publicClient = makeDispatchingPublicClient({
      deployed: true,
      activeGrantLogs: [{ hash: delegationGrantHash(predecessor), delegation: predecessor }],
    });
    const fetchMock = makeRoutedFetch({
      "/grant/activate/sponsor": honestSponsor,
      "/grant/activate/submit": { txHash: "0xtx1", outcome: "activated", delegationGrantHash: `0x${"ab".repeat(32)}` },
      "/dsl/commit/stage": { commitment: dslCommitment(SALT, YAML), engineSig: FAKE_ENGINE_SIG, dslVersion: 2, attestationValidUntil: freshValidUntil() },
      "/dsl/commit/sponsor": honestSponsor,
      "/dsl/commit/submit": { txHash: "0xtx2", kind: "committed" },
    });
    const anafi = makeClient(fetchMock, recordingWallet(), publicClient);

    await anafi.onboard({ eoa: EOA, yaml: YAML, salt: SALT, perTxMax: 1n, grantSalt: 1n });

    const op = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body).unsignedOp as UserOpV07;
    const [mode, executionCalldata] = decodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, data: op.callData }).args as [`0x${string}`, `0x${string}`];
    // ERC-7579 batch mode: disable-then-activate in one operation, rather than
    // the bare single call a first grant takes.
    expect(mode).toBe(`0x01${"00".repeat(31)}`);
    const [disabled, activated] = switchBatchGrantHashes(executionCalldata);
    expect(disabled).toBe(delegationGrantHash(predecessor));
    expect(activated).not.toBe(delegationGrantHash(predecessor));
  });

  it("stops the live-grant rotation at a failed handover — the rule commit is never staged", async () => {
    const predecessor = {
      ...buildDelegation({ delegate: ANAFI_REGISTRY, delegator: AA, authority: ROOT_AUTHORITY, caveatEnforcer: CAVEAT_ENFORCER, perTxMax: 1n, salt: 2n }),
      signature: FAKE_SIG,
    };
    const publicClient = makeDispatchingPublicClient({
      deployed: true,
      activeGrantLogs: [{ hash: delegationGrantHash(predecessor), delegation: predecessor }],
    });
    const walletClient = recordingWallet();
    const fetchMock = makeRoutedFetch({
      "/grant/activate/sponsor": honestSponsor,
      "/grant/activate/submit": { txHash: "0xtx1", outcome: "inner_reverted", revertReason: "0xdead" },
    });
    const anafi = makeClient(fetchMock, walletClient, publicClient);

    const { result } = await anafi.onboard({ eoa: EOA, yaml: YAML, salt: SALT, perTxMax: 1n, grantSalt: 1n });

    // No findings, and for a stronger reason than "the document was clean": no
    // document was ever staged, so the engine was never asked to look at one.
    expect(result).toEqual({ txHash: "0xtx1", outcome: "inner_reverted", revertReason: "0xdead", warnings: [] });
    // Only the activation's two calls went out; a `/dsl/commit/stage` request
    // here would mean the composite kept going past a dead grant.
    expect(fetchMock.mock.calls.map(([url]) => (url as string).split("/").pop())).toEqual(["sponsor", "submit"]);
  });

  it("stages only the sealed DSL — the grant travels in the op's own calldata, never to the backend", async () => {
    const publicClient = makeDispatchingPublicClient();
    const fetchMock = makeRoutedFetch(onboardRoutes());
    const anafi = makeClient(fetchMock, recordingWallet(), publicClient);

    await anafi.onboard({ eoa: EOA, yaml: YAML, salt: SALT, perTxMax: 60_000_000n, grantSalt: 7n });

    // The same bare `{ sealed }` body every DSL stage sends — the onboard
    // stage route *is* the DSL-commit stage handler. The delegation is public
    // chain state the batch publishes itself, so it appears nowhere here.
    const stageBody = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);
    expect(Object.keys(stageBody)).toEqual(["sealed"]);
    expect(Array.isArray(stageBody.sealed.kem_pk)).toBe(true);
    expect(Array.isArray(stageBody.sealed.ct)).toBe(true);
  });

  it("carries the deploy in `initCode` and batches activate-then-commit", async () => {
    const publicClient = makeDispatchingPublicClient();
    const fetchMock = makeRoutedFetch(onboardRoutes());
    const anafi = makeClient(fetchMock, recordingWallet(), publicClient);

    await anafi.onboard({ eoa: EOA, yaml: YAML, salt: SALT, perTxMax: 1n, grantSalt: 1n });

    const sponsorBody = JSON.parse((fetchMock.mock.calls[1][1] as { body: string }).body);
    const op = sponsorBody.unsignedOp as UserOpV07;
    expect(op.factory).toBe(WALLET_FACTORY);
    expect(op.factoryData?.startsWith("0x")).toBe(true);
    expect(op.factoryData?.length).toBeGreaterThan(10);

    // ERC-7579 batch mode: `0x01` in the most-significant byte of `mode`. The
    // leg order (activate, then commit) is what the backend's onboard shape
    // gate expects.
    const decoded = decodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, data: op.callData });
    expect(decoded.functionName).toBe("execute");
    const [mode] = decoded.args as [`0x${string}`, `0x${string}`];
    expect(mode).toBe(`0x01${"00".repeat(31)}`);
  });

  it("stops at a mismatched DSL echo, after the grant signature but before the operation's", async () => {
    const publicClient = makeDispatchingPublicClient();
    const walletClient = recordingWallet();
    const fetchMock = makeRoutedFetch(onboardRoutes({ commitment: `0x${"99".repeat(32)}` }));
    const anafi = makeClient(fetchMock, walletClient, publicClient);

    await expect(anafi.onboard({ eoa: EOA, yaml: YAML, salt: SALT, perTxMax: 1n, grantSalt: 1n })).rejects.toThrow(/commitment mismatch/);
    expect(walletClient.signTypedData).toHaveBeenCalledTimes(1);
  });
});

describe("activateGrant", () => {
  const perTxMax = 60_000_000n;
  const salt = 7n;

  function activateRoutes() {
    return {
      "/grant/activate/sponsor": honestSponsor,
      "/grant/activate/submit": { txHash: "0xtx", outcome: "activated", delegationGrantHash: `0x${"ab".repeat(32)}` },
    };
  }

  it("signs the grant under the DelegationManager's domain and the op under the wallet's — not the same domain for both", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const walletClient = recordingWallet();
    const anafi = makeClient(makeRoutedFetch(activateRoutes()), walletClient, publicClient);

    await anafi.activateGrant({ aa: AA, eoa: EOA, perTxMax, salt });

    expect(walletClient.signTypedData).toHaveBeenCalledTimes(2);
    const [grantCall, opCall] = walletClient.signTypedData.mock.calls;
    expect(grantCall[0].domain.name).toBe("DelegationManager");
    expect(opCall[0].domain.name).toBe("MultiSigDeleGator");

    // `readRootAuthority` and `readDelegationManagerDomain` both need
    // `AnafiRegistry.delegationManager()`'s address; the flow reads it once and
    // passes it to both rather than each re-fetching the same immutable value.
    const delegationManagerReads = publicClient.readContract.mock.calls.filter(([arg]: [{ functionName: string }]) => arg.functionName === "delegationManager");
    expect(delegationManagerReads).toHaveLength(1);
  });

  it("has no engine hop at all — nothing is staged and nothing is sealed", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const fetchMock = makeRoutedFetch(activateRoutes());
    const anafi = makeClient(fetchMock, recordingWallet(), publicClient);

    await anafi.activateGrant({ aa: AA, eoa: EOA, perTxMax, salt });

    // Two calls, sponsor and submit: the grant is public chain state, so there
    // is no staging round trip to make.
    expect(fetchMock.mock.calls.map(([url]) => (url as string).split("/").pop())).toEqual(["sponsor", "submit"]);
    expect(publicClient.readContract).not.toHaveBeenCalledWith(expect.objectContaining({ functionName: "engineEncKey" }));
  });

  it("is a single-call activation with no disable leg when there is no live grant", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const fetchMock = makeRoutedFetch(activateRoutes());
    const anafi = makeClient(fetchMock, recordingWallet(), publicClient);

    await anafi.activateGrant({ aa: AA, eoa: EOA, perTxMax, salt });

    const op = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body).unsignedOp as UserOpV07;
    const [mode] = decodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, data: op.callData }).args as [`0x${string}`, `0x${string}`];
    // CALLTYPE_SINGLE — nothing to disable, so nothing to batch with.
    expect(mode).toBe(`0x${"00".repeat(32)}`);
  });

  it("becomes an atomic disable-then-activate batch when a live grant is handed over", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const fetchMock = makeRoutedFetch(activateRoutes());
    const anafi = makeClient(fetchMock, recordingWallet(), publicClient);
    const predecessor = {
      ...buildDelegation({ delegate: ANAFI_REGISTRY, delegator: AA, authority: ROOT_AUTHORITY, caveatEnforcer: CAVEAT_ENFORCER, perTxMax: 1n, salt: 1n }),
      signature: FAKE_SIG,
    };

    await anafi.activateGrant({ aa: AA, eoa: EOA, perTxMax, salt, predecessor });

    const op = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body).unsignedOp as UserOpV07;
    const [mode, executionCalldata] = decodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, data: op.callData }).args as [`0x${string}`, `0x${string}`];
    expect(mode).toBe(`0x01${"00".repeat(31)}`);
    // The batch must disable the outgoing grant itself: the registry refuses a
    // successor while the grant it recorded is still enabled, and this leg is
    // what satisfies that check in the same transaction.
    const [disabled, activated] = switchBatchGrantHashes(executionCalldata);
    expect(disabled).toBe(delegationGrantHash(predecessor));
    expect(activated).not.toBe(delegationGrantHash(predecessor));
  });

  it("a throwing onStep does not discard the grant signature the user already approved", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const steps: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const anafi = makeClient(makeRoutedFetch(activateRoutes()), recordingWallet(), publicClient);

    const { result } = await anafi.activateGrant({
      aa: AA,
      eoa: EOA,
      perTxMax,
      salt,
      onStep: (s) => {
        steps.push(s);
        if (s === "grant") throw new Error("boom — simulated onStep bug");
      },
    });

    expect(steps).toEqual(["grant", "userop"]);
    expect(result.txHash).toBe("0xtx");
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("grant"), expect.any(Error));
    warnSpy.mockRestore();
  });
});

describe("revokeGrant", () => {
  it("is one signature over a bare disableDelegation — not an execute-wrapped call", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const walletClient = recordingWallet();
    const fetchMock = makeRoutedFetch({
      "/grant/revoke/sponsor": honestSponsor,
      "/grant/revoke/submit": { txHash: "0xtx", kind: "revoked", delegationGrantHash: "0xhash" },
    });
    const anafi = makeClient(fetchMock, walletClient, publicClient);
    const delegation = buildDelegation({ delegate: ANAFI_REGISTRY, delegator: AA, authority: ROOT_AUTHORITY, caveatEnforcer: CAVEAT_ENFORCER, perTxMax: 1n, salt: 1n });

    const result = await anafi.revokeGrant({ aa: AA, eoa: EOA, delegation });

    expect(result).toEqual({ txHash: "0xtx", kind: "revoked", delegationGrantHash: "0xhash" });
    expect(walletClient.signTypedData).toHaveBeenCalledTimes(1);
    const op = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body).unsignedOp as UserOpV07;
    expect(decodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, data: op.callData }).functionName).toBe("disableDelegation");
  });
});

describe("send", () => {
  function sendRoutes() {
    return { "/send/sponsor": honestSponsor, "/send/submit": { txHash: "0xtx", kind: "sent" } };
  }

  it("moves the native coin as a valued call with no calldata", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const fetchMock = makeRoutedFetch(sendRoutes());
    const anafi = makeClient(fetchMock, recordingWallet(), publicClient);
    const recipient = `0x${"dd".repeat(20)}` as `0x${string}`;

    await anafi.send({ aa: AA, eoa: EOA, recipient, amount: 5n });

    const op = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body).unsignedOp as UserOpV07;
    const [, executionCalldata] = decodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, data: op.callData }).args as [`0x${string}`, `0x${string}`];
    // `target(20) ‖ value(32) ‖ inner` — the recipient itself, five wei, and
    // nothing after it.
    expect(executionCalldata).toBe(`0x${"dd".repeat(20)}${"00".repeat(31)}05`);
  });

  it("moves an ERC-20 as a zero-value call to the token", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const fetchMock = makeRoutedFetch(sendRoutes());
    const anafi = makeClient(fetchMock, recordingWallet(), publicClient);
    const token = `0x${"cc".repeat(20)}` as `0x${string}`;
    const recipient = `0x${"dd".repeat(20)}` as `0x${string}`;

    await anafi.send({ aa: AA, eoa: EOA, recipient, amount: 5n, token });

    const op = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body).unsignedOp as UserOpV07;
    const [, executionCalldata] = decodeFunctionData({ abi: MULTISIG_DELEGATOR_ABI, data: op.callData }).args as [`0x${string}`, `0x${string}`];
    expect(executionCalldata.startsWith(`0x${"cc".repeat(20)}${"00".repeat(32)}a9059cbb`)).toBe(true);
  });
});

describe("wallet address", () => {
  it("predicts the CREATE2 image without deploying anything", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true });
    const anafi = makeClient(vi.fn(), recordingWallet(), publicClient);

    expect(await anafi.predictWallet(EOA)).toBe(AA);
    const call = publicClient.readContract.mock.calls[0][0] as { address: string; functionName: string; args: unknown[] };
    expect(call).toMatchObject({ address: WALLET_FACTORY, functionName: "getAddress", args: [EOA] });
  });

  it("answers the code at the address, in both directions", async () => {
    const empty = makeClient(vi.fn(), recordingWallet(), makeDispatchingPublicClient({ deployed: false }));
    const withCode = makeClient(vi.fn(), recordingWallet(), makeDispatchingPublicClient({ deployed: true }));

    expect(await empty.isWalletDeployed(AA)).toBe(false);
    expect(await withCode.isWalletDeployed(AA)).toBe(true);
  });

  // The distinction this probe exists to make, and the one it used to
  // collapse: a `try/catch` around a call the wallet answers only once
  // deployed reported an RPC blip, a 429, a timeout and a hostile provider
  // alike as "no code at this address". A caller reads that as an account
  // that can have granted nothing — so the page records no grant, takes its
  // Revoke control off an account whose delegation may be live and firing,
  // and offers to onboard over it instead.
  it("rejects a read that failed rather than reporting it as no code", async () => {
    const publicClient = {
      ...makeDispatchingPublicClient({ deployed: true }),
      getCode: vi.fn(async () => {
        throw new Error("HTTP request failed: 429 Too Many Requests");
      }),
    };
    const anafi = makeClient(vi.fn(), recordingWallet(), publicClient);

    await expect(anafi.isWalletDeployed(AA)).rejects.toThrow(/429/);
  });
});

describe("the config's chain", () => {
  it("is refused when the token and the chain id name different chains", () => {
    // The pair type-checks: both fields are well-formed, they just disagree.
    // Unchecked, this client would sign under X Layer's EIP-712 domains and
    // seal its documents under anvil's tag, and the first thing to notice
    // would be the engine refusing an envelope it cannot open.
    expect(() =>
      createAnafiClient({
        backendUrl: "http://backend",
        chainId: 196,
        network: "anvil",
        addresses: {
          anafiRegistry: ANAFI_REGISTRY,
          dslRegistry: DSL_REGISTRY,
          walletFactory: WALLET_FACTORY,
          caveatEnforcer: CAVEAT_ENFORCER,
          entryPoint: ENTRY_POINT,
          paymaster: PAYMASTER,
        },
        publicClient: makeDispatchingPublicClient() as never,
        walletClient: recordingWallet() as never,
        fetchImpl: vi.fn() as never,
      }),
    ).toThrow(/network anvil is chain 31337, not the configured chainId 196/);
  });

  it("is refused as an unknown token when the network is outside the union, not as a mismatch against no chain", () => {
    // The cast is the point: TypeScript refuses this token at the call site, so
    // the guard is what a plain-JS consumer of the published package hits. A
    // near miss is the dangerous one, and the chain-id compare cannot report it
    // honestly — there is no table entry to compare against, so it would call
    // the token a chain of `undefined` instead of a token no deployment knows.
    const build = () =>
      createAnafiClient({
        backendUrl: "http://backend",
        chainId: 196,
        network: "xlayermainnet" as unknown as Network,
        addresses: {
          anafiRegistry: ANAFI_REGISTRY,
          dslRegistry: DSL_REGISTRY,
          walletFactory: WALLET_FACTORY,
          caveatEnforcer: CAVEAT_ENFORCER,
          entryPoint: ENTRY_POINT,
          paymaster: PAYMASTER,
        },
        publicClient: makeDispatchingPublicClient() as never,
        walletClient: recordingWallet() as never,
        fetchImpl: vi.fn() as never,
      });
    expect(build).toThrow(/network must be one of .*xlayer-mainnet.*, got "xlayermainnet"/);
    expect(build).not.toThrow(/is chain undefined/);
  });

  it("pairs every token with the chain id Rust gives it", () => {
    // `NETWORK_CHAIN_IDS` is this package's copy of `Network::chain_id()`, and
    // the check above is only as good as that copy: a wrong id here refuses
    // the honest config and accepts the mismatched one. The vector map is
    // generated from the enum, so a chain added or renumbered in Rust reds
    // this test rather than reaching a browser.
    const expected = Object.fromEntries(Object.entries(vectors.networkChainIds).map(([network, chainId]) => [network, Number(chainId)]));
    expect(NETWORK_CHAIN_IDS).toEqual(expected);
  });
});

describe("readActiveGrant", () => {
  const grantA = { hash: `0x${"a1".repeat(32)}` as `0x${string}`, delegation: { delegator: AA, salt: "1" } };
  const grantB = { hash: `0x${"b2".repeat(32)}` as `0x${string}`, delegation: { delegator: AA, salt: "2" } };

  it("returns null when the wallet has never activated a grant", async () => {
    const anafi = makeClient(vi.fn(), recordingWallet(), makeDispatchingPublicClient({ deployed: true }));
    expect(await anafi.readActiveGrant(AA)).toBeNull();
  });

  it("returns the newest grant that is not disabled", async () => {
    const publicClient = makeDispatchingPublicClient({ deployed: true, activeGrantLogs: [grantA, grantB] });
    const anafi = makeClient(vi.fn(), recordingWallet(), publicClient);

    expect(await anafi.readActiveGrant(AA)).toEqual(grantB.delegation);
  });

  it("skips a disabled grant and falls back to the older one still live", async () => {
    // A revoke disables the newest without emitting a new activation, so
    // reading only the last event would report a dead grant as live.
    const publicClient = makeDispatchingPublicClient({ deployed: true, activeGrantLogs: [grantA, grantB], disabled: [grantB.hash] });
    const anafi = makeClient(vi.fn(), recordingWallet(), publicClient);

    expect(await anafi.readActiveGrant(AA)).toEqual(grantA.delegation);
  });

  it("returns null when every grant it finds has been disabled", async () => {
    const publicClient = makeDispatchingPublicClient({
      deployed: true,
      activeGrantLogs: [grantA, grantB],
      disabled: [grantA.hash, grantB.hash],
    });
    const anafi = makeClient(vi.fn(), recordingWallet(), publicClient);

    expect(await anafi.readActiveGrant(AA)).toBeNull();
  });

  // The chunked mode a real chain's RPC range caps force (`logScan`): the scan
  // must walk backward from the head, stop at the newest window that answers,
  // and never look behind `fromBlock`.
  describe("with logScan", () => {
    it("stops at the newest window holding a live grant", async () => {
      const publicClient = makeDispatchingPublicClient({ deployed: true, activeGrantLogs: [grantA] });
      const anafi = makeClient(vi.fn(), recordingWallet(), publicClient, { fromBlock: 10n, chunkBlocks: 25n });

      expect(await anafi.readActiveGrant(AA)).toEqual(grantA.delegation);
      // Head is 100 (the stub's getBlockNumber), so the first window is
      // [76, 100] — and a hit there must end the walk after one request.
      expect(publicClient.getLogs).toHaveBeenCalledTimes(1);
      expect(publicClient.getLogs).toHaveBeenCalledWith(expect.objectContaining({ fromBlock: 76n, toBlock: 100n }));
    });

    it("walks the whole range down to fromBlock before concluding no grant", async () => {
      const publicClient = makeDispatchingPublicClient({ deployed: true });
      const anafi = makeClient(vi.fn(), recordingWallet(), publicClient, { fromBlock: 10n, chunkBlocks: 25n });

      expect(await anafi.readActiveGrant(AA)).toBeNull();
      // [76,100] [51,75] [26,50] [10,25] — the last window is clamped to the
      // floor, and nothing is requested behind it.
      const ranges = publicClient.getLogs.mock.calls.map((c: { fromBlock: bigint; toBlock: bigint }[]) => [c[0].fromBlock, c[0].toBlock]);
      expect(ranges).toEqual([
        [76n, 100n],
        [51n, 75n],
        [26n, 50n],
        [10n, 25n],
      ]);
    });
  });
});

describe("getActivity", () => {
  it("GETs the wallet's activity feed under an abort signal", async () => {
    // The signal is the load-bearing half. This is the one request a caller
    // *polls*, and both feeds guard their poll with an `inFlight` flag whose
    // `finally` waits on this await — so a request that never settles pins the
    // flag raised, every later tick returns early, no catch fires, and the
    // panel freezes on stale rows while still reporting itself live.
    const items = [{ seq: 2, status: "confirmed", createdAt: 100 }];
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(items));
    const anafi = makeClient(fetchMock, recordingWallet(), { readContract: vi.fn() });

    const result = await anafi.getActivity(AA);

    expect(result).toEqual(items);
    expect(fetchMock).toHaveBeenCalledWith(`http://backend/api/wallets/${AA}/activity`, { signal: expect.any(AbortSignal) });
  });

  it("bounds the poll at a few ticks, not the submit path's minutes", () => {
    // The bound is what makes the signal above worth passing, and one sized
    // for `.../submit` — which waits on a real receipt — is a hang with extra
    // steps here: ninety ticks of stale rows and no error before it fires.
    // Pinned as an order of magnitude rather than an exact number, so tuning
    // stays free while re-borrowing the submit-path constant does not.
    const POLL_INTERVAL_MS = 2_000; // `ActivityStrip.tsx` / `ActivityFeed.tsx`
    expect(ACTIVITY_REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(2 * POLL_INTERVAL_MS);
    expect(ACTIVITY_REQUEST_TIMEOUT_MS).toBeLessThanOrEqual(15 * POLL_INTERVAL_MS);
  });
});

describe("readEngineEncKey", () => {
  it("rejects a 63-hex-nibble key instead of silently corrupting it", async () => {
    // Regression for the same viem left-pad hazard `assertBytes32Hex` guards
    // against elsewhere in this SDK: hexToBytes left-pads an odd-length hex
    // string rather than rejecting it, so a post-decode length check alone
    // would let a one-nibble-short key through with its first byte corrupted.
    const publicClient = { readContract: vi.fn().mockResolvedValue(`0x${"1".repeat(63)}`) };
    const anafi = makeClient(vi.fn(), recordingWallet(), publicClient);

    await expect(anafi.readEngineEncKey()).rejects.toThrow(/32 bytes/);
  });

  it("returns the on-chain key as 32 raw bytes, not re-cached across calls", async () => {
    const publicClient = { readContract: vi.fn().mockResolvedValue(`0x${"11".repeat(32)}`) };
    const anafi = makeClient(vi.fn(), recordingWallet(), publicClient);

    const key = await anafi.readEngineEncKey();
    expect(key).toHaveLength(32);
    expect(key[0]).toBe(0x11);

    await anafi.readEngineEncKey();
    expect(publicClient.readContract).toHaveBeenCalledTimes(2);
  });
});

/**
 * The sealed refusal leg, with this file standing in for the engine the way
 * `channel.test.ts` does: it holds the recipient's X25519 key, so it can
 * rebuild the HPKE context from the sealed push, export the same response
 * key, and seal the refusal exactly as `Responder::seal_response` would.
 *
 * Driven through `commitDsl` rather than through the opener: the engine's
 * words reach a user only if the stage call is handed that push's own response
 * secret, and an opener test passes whether or not it is.
 */
describe("a stage push the engine refuses", () => {
  const RESPONSE_EXPORT_CTX = new TextEncoder().encode("anafi/confidential-call/resp/v1");
  const RESPONSE_KEY_LEN = 32;

  /** The response key the engine exports while opening `sealed` — the same key
   * `sealRequest` left with the pusher. */
  async function engineResponseKey(engine: CryptoKeyPair, sealed: SealedEnvelope): Promise<ArrayBuffer> {
    const recipient = await suite.createRecipientContext({
      recipientKey: engine.privateKey,
      enc: new Uint8Array(sealed.kem_pk),
      info: dslSealInfo("anvil", AA),
    });
    await recipient.open(new Uint8Array(sealed.ct));
    return recipient.export(RESPONSE_EXPORT_CTX as unknown as ArrayBuffer, RESPONSE_KEY_LEN);
  }

  /** Seal `refusal` the way the engine's `seal_dsl_refusal` does, and wrap it
   * in the `invalid_dsl` error body the stage `422` carries. */
  async function invalidDslBody(responseKey: ArrayBuffer, refusal: unknown): Promise<string> {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const aead = suite.aead.createEncryptionContext(responseKey);
    const ct = new Uint8Array(await aead.seal(nonce, new TextEncoder().encode(JSON.stringify(refusal)), new Uint8Array()));
    return JSON.stringify({ error: "invalid_dsl", sealed_error: { nonce: Array.from(nonce), ct: Array.from(ct) } });
  }

  /** One `commitDsl` whose stage call is answered `422` with `refusalBody`,
   * built from the very envelope the client sealed to the engine key it read
   * on chain — this test's own. */
  async function commitAgainstRefusal(refusalBody: (engine: CryptoKeyPair, sealed: SealedEnvelope) => Promise<string>): Promise<void> {
    const engine = await suite.kem.generateKeyPair();
    const enginePubkey = bytesToHex(new Uint8Array(await suite.kem.serializePublicKey(engine.publicKey)));
    const publicClient = { readContract: vi.fn(async () => enginePubkey) };
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const { sealed } = JSON.parse(init?.body as string) as { sealed: SealedEnvelope };
      return new Response(await refusalBody(engine, sealed), { status: 422 });
    });
    const anafi = makeClient(fetchMock, recordingWallet(), publicClient);
    await anafi.commitDsl({ aa: AA, eoa: EOA, yaml: YAML, salt: SALT });
  }

  /** Runs `body` with `console.error` spied out, and hands back how many
   * lines it logged — the two fallback cases differ on exactly that count. */
  async function countConsoleErrors(body: () => Promise<void>): Promise<number> {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await body();
      return spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
  }

  it("throws the engine's own words out of the sealed invalid_dsl body", async () => {
    const message = "rule 'daily': calendar requires at least one of day_of_month or day_of_week";
    await expect(
      commitAgainstRefusal(async (engine, sealed) => invalidDslBody(await engineResponseKey(engine, sealed), { message })),
    ).rejects.toThrow(`the engine refused the document: ${message}`);
  });

  it("keeps the status line for a legacy static body, without a console line", async () => {
    const logged = await countConsoleErrors(async () => {
      await expect(commitAgainstRefusal(async () => "could not open or validate the sealed DSL")).rejects.toThrow(
        /failed: 422 could not open or validate the sealed DSL/,
      );
    });
    expect(logged, "an older engine's static line is the expected case, not an anomaly").toBe(0);
  });

  it("keeps the status line and logs once when the reply does not open under this push's secret", async () => {
    // A body sealed for a DIFFERENT push: the secret the client kept exports a
    // different key, so the open fails and it falls back.
    const logged = await countConsoleErrors(async () => {
      await expect(
        commitAgainstRefusal(async (engine) => {
          const enginePubkey = new Uint8Array(await suite.kem.serializePublicKey(engine.publicKey));
          const other = await sealRequest(enginePubkey, dslSealInfo("anvil", AA), new TextEncoder().encode("a different push"));
          return invalidDslBody(await engineResponseKey(engine, other.sealed), { message: "not for you" });
        }),
      ).rejects.toThrow(/failed: 422/);
    });
    expect(logged, "a body that claimed a refusal and did not open is the one anomaly").toBe(1);
  });
});
