import { bytesToHex } from "viem";
import { describe, expect, it, vi } from "vitest";
import {
  BackendRequestError,
  RedemptionSkipOutcomeUnknownError,
  RedemptionSkipRefusedError,
} from "../src/backendErrors";
import { CONFIDENTIAL_CALL_REQUEST_INFO } from "../src/channel";
import { createAnafiClient, type AnafiPublicClient } from "../src/client";
import { REDEMPTION_SKIP_REQUEST_TIMEOUT_MS, redemptionSkipSiweResourceUri } from "../src/redemptionSkip";
import { suite, type SealedEnvelope } from "../src/seal";
import type { Hex } from "../src/types";
import { openRequestAndSealJsonReply } from "./channelHarness";

const AA = `0x${"Aa".repeat(20)}` as Hex;
const EOA = `0x${"ee".repeat(20)}` as Hex;
const REDEMPTION_ID = `0x${"0B".repeat(32)}` as Hex;
const OWNER_SIG = `0x${"66".repeat(65)}` as Hex;
const ZERO = `0x${"00".repeat(20)}` as Hex;
const SKIP_PATH = `/api/wallets/${AA}/redemptions/${REDEMPTION_ID}/skip`;

describe("redemptionSkipSiweResourceUri", () => {
  it("the skip resource URI matches the engine's known answer", () => {
    expect(redemptionSkipSiweResourceUri(`0x${"00".repeat(19)}AA` as Hex, `0x${"00".repeat(31)}BB` as Hex)).toBe(
      "urn:anafi:redemption-skip:0x00000000000000000000000000000000000000aa:0x00000000000000000000000000000000000000000000000000000000000000bb",
    );
  });
});

/** A client whose registry names `engineKeyPair`'s public key and whose backend answers with `answer`. */
async function buildSkipClient(answer: (url: string, init: RequestInit) => Promise<Response>) {
  const engineKeyPair = await suite.kem.generateKeyPair();
  const engineEncKey = bytesToHex(new Uint8Array(await suite.kem.serializePublicKey(engineKeyPair.publicKey)));
  const publicClient = { readContract: vi.fn().mockResolvedValue(engineEncKey) } as unknown as AnafiPublicClient;
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) =>
    answer(url, init ?? {}),
  ) as unknown as typeof fetch;
  const signMessage = vi.fn().mockResolvedValue(OWNER_SIG);
  const client = createAnafiClient({
    backendUrl: "http://backend",
    chainId: 31337,
    network: "anvil",
    siweDomain: "example.anafi.xyz",
    addresses: {
      anafiRegistry: ZERO,
      dslRegistry: ZERO,
      safe: { singleton: ZERO, singletonL2: ZERO, toL2Setup: ZERO, proxyFactory: ZERO, multiSend: ZERO },
    },
    delegationAdapters: {},
    native: "ETH",
    erc20s: [],
    publicClient,
    walletClient: { signTypedData: vi.fn(), signMessage, sendTransaction: vi.fn() },
    fetchImpl,
  });
  return { client, engineKeyPair, fetchImpl, signMessage };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("skipRedemption", () => {
  it("skipRedemption seals the plaintext and opens the reply", async () => {
    const openedRequests: unknown[] = [];
    let requestTimeoutSignal: AbortSignal | null | undefined;
    const { client, engineKeyPair, signMessage } = await buildSkipClient(async (url, init) => {
      expect(url).toBe(`http://backend${SKIP_PATH}`);
      requestTimeoutSignal = init.signal;
      const { sealed } = JSON.parse(String(init.body)) as { sealed: SealedEnvelope };
      const exchange = await openRequestAndSealJsonReply(
        engineKeyPair.privateKey,
        sealed,
        CONFIDENTIAL_CALL_REQUEST_INFO,
        { status: "withdrawn", withdrawal_cause: "owner_skip" },
      );
      openedRequests.push(exchange.request);
      return jsonResponse({ sealed: exchange.response });
    });

    await expect(client.skipRedemption({ aa: AA, eoa: EOA, redemptionId: REDEMPTION_ID })).resolves.toEqual({
      status: "withdrawn",
      withdrawalCause: "owner_skip",
    });

    const siweMessage = signMessage.mock.calls[0]?.[0].message as string;
    expect(siweMessage).toContain(`- ${redemptionSkipSiweResourceUri(AA, REDEMPTION_ID)}`);
    expect(openedRequests).toEqual([{ aa: AA, siwe_message: siweMessage, signature: OWNER_SIG }]);
    expect(requestTimeoutSignal).toBeInstanceOf(AbortSignal);
    expect(REDEMPTION_SKIP_REQUEST_TIMEOUT_MS).toBe(30_000);
  });

  it("a 409 refusal throws RedemptionSkipRefusedError with its status", async () => {
    const { client } = await buildSkipClient(async () =>
      jsonResponse({ code: "transaction_exists", status: "in_progress" }, 409),
    );
    const failure = await client
      .skipRedemption({ aa: AA, eoa: EOA, redemptionId: REDEMPTION_ID })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RedemptionSkipRefusedError);
    expect(failure).toMatchObject({ status: 409, code: "transaction_exists", currentStatus: "in_progress" });
  });

  it("a 404 refusal with no task status throws RedemptionSkipRefusedError with a null status", async () => {
    const { client } = await buildSkipClient(async () =>
      jsonResponse({ code: "unknown_redemption", status: null }, 404),
    );
    await expect(client.skipRedemption({ aa: AA, eoa: EOA, redemptionId: REDEMPTION_ID })).rejects.toMatchObject({
      name: "RedemptionSkipRefusedError",
      code: "unknown_redemption",
      currentStatus: null,
    });
  });

  it("a 502 and a transport failure both throw RedemptionSkipOutcomeUnknownError", async () => {
    for (const answer of [
      async () => new Response("engine unreachable", { status: 502 }),
      async () => new Response("", { status: 504 }),
      async () => {
        throw new TypeError("fetch failed");
      },
      async () => jsonResponse({ sealed: { nonce: [1, 2, 3], ct: [4, 5, 6] } }),
      async () => new Response("not json", { status: 200 }),
    ]) {
      const { client } = await buildSkipClient(answer);
      await expect(client.skipRedemption({ aa: AA, eoa: EOA, redemptionId: REDEMPTION_ID })).rejects.toBeInstanceOf(
        RedemptionSkipOutcomeUnknownError,
      );
    }
  });

  it("a 2xx success whose body does not decode keeps its status in RedemptionSkipOutcomeUnknownError", async () => {
    for (const [status, body] of [
      [202, "not json"],
      [201, JSON.stringify({ sealed: "not an envelope" })],
    ] as const) {
      const { client } = await buildSkipClient(async () => new Response(body, { status }));
      const failure = await client
        .skipRedemption({ aa: AA, eoa: EOA, redemptionId: REDEMPTION_ID })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(RedemptionSkipOutcomeUnknownError);
      expect(failure).toMatchObject({ status, responseText: "" });
    }
  });

  it("a 502 whose body stream fails keeps its status in RedemptionSkipOutcomeUnknownError", async () => {
    const failingBody = new ReadableStream({
      start(controller) {
        controller.error(new TypeError("stream broke"));
      },
    });
    const { client } = await buildSkipClient(async () => new Response(failingBody, { status: 502 }));
    const failure = await client
      .skipRedemption({ aa: AA, eoa: EOA, redemptionId: REDEMPTION_ID })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RedemptionSkipOutcomeUnknownError);
    expect(failure).toMatchObject({ status: 502, responseText: "" });
  });

  it("any 5xx but 503 throws RedemptionSkipOutcomeUnknownError with its status", async () => {
    for (const status of [500, 501, 505]) {
      const { client } = await buildSkipClient(async () => new Response("engine failed", { status }));
      const failure = await client
        .skipRedemption({ aa: AA, eoa: EOA, redemptionId: REDEMPTION_ID })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(RedemptionSkipOutcomeUnknownError);
      expect(failure).toMatchObject({ status });
    }
  });

  it("a 404 or 409 whose refusal body does not decode throws RedemptionSkipOutcomeUnknownError", async () => {
    for (const status of [404, 409]) {
      const { client } = await buildSkipClient(async () => new Response("not a refusal", { status }));
      const failure = await client
        .skipRedemption({ aa: AA, eoa: EOA, redemptionId: REDEMPTION_ID })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(RedemptionSkipOutcomeUnknownError);
      expect(failure).toMatchObject({ status });
    }
  });

  it("an answer of any status whose body stream fails throws RedemptionSkipOutcomeUnknownError", async () => {
    for (const status of [409, 422, 503]) {
      const failingBody = new ReadableStream({
        start(controller) {
          controller.error(new TypeError("stream broke"));
        },
      });
      const { client } = await buildSkipClient(async () => new Response(failingBody, { status }));
      const failure = await client
        .skipRedemption({ aa: AA, eoa: EOA, redemptionId: REDEMPTION_ID })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(RedemptionSkipOutcomeUnknownError);
      expect(failure).toMatchObject({ status, responseText: "" });
    }
  });

  it("a 422 and a 503 throw a plain BackendRequestError", async () => {
    for (const status of [422, 503]) {
      const { client } = await buildSkipClient(async () => new Response("refused", { status }));
      const failure = await client
        .skipRedemption({ aa: AA, eoa: EOA, redemptionId: REDEMPTION_ID })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(BackendRequestError);
      expect(failure).not.toBeInstanceOf(RedemptionSkipRefusedError);
      expect(failure).not.toBeInstanceOf(RedemptionSkipOutcomeUnknownError);
      expect(failure).toMatchObject({ status });
    }
  });

  it("a wallet that refuses to sign throws its own error before any request", async () => {
    const { client, fetchImpl, signMessage } = await buildSkipClient(async () => jsonResponse({}));
    const walletRefusal = new Error("User rejected the request.");
    signMessage.mockRejectedValue(walletRefusal);
    await expect(client.skipRedemption({ aa: AA, eoa: EOA, redemptionId: REDEMPTION_ID })).rejects.toBe(walletRefusal);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
