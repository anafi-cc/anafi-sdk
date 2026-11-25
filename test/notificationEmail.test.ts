import { bytesToHex, getAddress } from "viem";
import { describe, expect, it, vi } from "vitest";
import { createAnafiClient, type AnafiPublicClient } from "../src/client";
import {
  canonicalNotificationEmail,
  notificationEmailCodeResourceUri,
  notificationEmailCodeSiweMessage,
  notificationEmailSealInfo,
  readNotificationEmailCodeRequestReply,
  readNotificationEmailCodeVerifyReply,
  type NotificationEmailRoute,
} from "../src/notificationEmail";
import { suite, type SealedEnvelope } from "../src/seal";
import type { Hex } from "../src/types";
import { openRequestAndSealJsonReply } from "./channelHarness";

const VECTOR_ACCOUNT = "0x1111111111111111111111111111111111111111" as Hex;
const VECTOR_RESOURCE_URI =
  "urn:anafi:notification-email-code:0x1111111111111111111111111111111111111111:0x29d1faaf48600bbf9ae2c222e221d8da4deb712da787cbf2cd9d17268993281e";
const VECTOR_REQUEST_CODE_SEAL_INFO =
  "0x616e6166692f6e6f74696669636174696f6e2d656d61696c2f726571756573742d636f64652f616e76696c2f1111111111111111111111111111111111111111";
const VECTOR_VERIFY_CODE_SEAL_INFO =
  "0x616e6166692f6e6f74696669636174696f6e2d656d61696c2f7665726966792d636f64652f616e76696c2f1111111111111111111111111111111111111111";
const AA = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Hex;
const EOA = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" as Hex;
const ADAPTER = "0x2222222222222222222222222222222222222222" as Hex;
const SIGNATURE = `0x${"66".repeat(65)}` as Hex;
const CODE_TOKEN = `0x${"12".repeat(16)}`;

function makeStubPublicClientWithEngineKey(engineKey: Hex): AnafiPublicClient {
  return {
    readContract: vi.fn(async ({ functionName }) => {
      if (functionName === "engineEncKey") return engineKey;
      throw new Error(`unexpected read ${functionName}`);
    }),
    getCode: vi.fn(),
    getBlockNumber: vi.fn(),
    waitForTransactionReceipt: vi.fn(),
    getBalance: vi.fn(),
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("notification-email cross-language encodings", () => {
  it("matches the Rust canonical-email vector and refuses forms outside the shared ASCII contract", () => {
    expect(canonicalNotificationEmail("  Alice.Example@Mail.Test ")).toBe("alice.example@mail.test");
    expect(canonicalNotificationEmail("Alice Example@mail.test")).toBeNull();
    expect(canonicalNotificationEmail("Alice <alice@mail.test>")).toBeNull();
    expect(canonicalNotificationEmail("álîce@mail.test")).toBeNull();
    expect(canonicalNotificationEmail("   \t\r\n")).toBeNull();
    // Rust's `is_ascii_whitespace` excludes vertical tab, so it is neither trimmed nor refused.
    expect(canonicalNotificationEmail("\vAlice@Mail.Test")).toBe("\valice@mail.test");
  });

  it("matches the Rust resource and both purpose-bound seal-info vectors", () => {
    const canonical = "alice.example@mail.test";
    expect(notificationEmailCodeResourceUri(VECTOR_ACCOUNT, canonical)).toBe(VECTOR_RESOURCE_URI);
    expect(bytesToHex(notificationEmailSealInfo("request_code", "anvil", VECTOR_ACCOUNT))).toBe(
      VECTOR_REQUEST_CODE_SEAL_INFO,
    );
    expect(bytesToHex(notificationEmailSealInfo("verify_code", "anvil", VECTOR_ACCOUNT))).toBe(
      VECTOR_VERIFY_CODE_SEAL_INFO,
    );
  });

  it("renders the same EIP-4361 field order, statement and sole resource as NotificationEmailCodeSignIn", () => {
    expect(
      notificationEmailCodeSiweMessage({
        domain: "app.anafi.xyz",
        uri: "https://app.anafi.xyz",
        owner: EOA,
        chainId: 31337,
        nonce: "abc12345",
        issuedAt: "2026-09-24T10:00:00.000Z",
        expiresAt: "2026-09-24T10:05:00.000Z",
        aa: AA,
        canonicalEmail: "alice@example.test",
      }),
    ).toBe(
      [
        "app.anafi.xyz wants you to sign in with your Ethereum account:",
        getAddress(EOA),
        "",
        `Verify alice@example.test to receive notifications from wallet ${AA.toLowerCase()}.`,
        "",
        "URI: https://app.anafi.xyz",
        "Version: 1",
        "Chain ID: 31337",
        "Nonce: abc12345",
        "Issued At: 2026-09-24T10:00:00.000Z",
        "Expiration Time: 2026-09-24T10:05:00.000Z",
        "Resources:",
        `- ${notificationEmailCodeResourceUri(AA, "alice@example.test")}`,
      ].join("\n"),
    );
  });
});

describe("notification-email reply readers", () => {
  const EMAIL = "alice.example@mail.test";

  it("reads every reply the Rust serde derives emit", () => {
    const requestOutcomes = [
      { kind: "already_verified" },
      { kind: "mail_not_configured" },
      { kind: "retry_after", seconds: 60 },
      { kind: "code_issued", code_token: "0x000102030405060708090a0b0c0d0e0f", delivery: "sent" },
      { kind: "code_issued", code_token: "0x000102030405060708090a0b0c0d0e0f", delivery: "failed" },
    ];
    for (const outcome of requestOutcomes) {
      const reply = { aa: VECTOR_ACCOUNT, email: EMAIL, outcome };
      expect(readNotificationEmailCodeRequestReply(reply)).toEqual(reply);
    }
    const invalidEmail = { aa: VECTOR_ACCOUNT, email: null, outcome: { kind: "invalid_email" } };
    expect(readNotificationEmailCodeRequestReply(invalidEmail)).toEqual(invalidEmail);

    for (const outcome of [{ kind: "verified" }, { kind: "wrong_code", attempts_left: 2 }]) {
      const reply = { aa: VECTOR_ACCOUNT, email: EMAIL, outcome };
      expect(readNotificationEmailCodeVerifyReply(reply)).toEqual(reply);
    }
    const tokenInvalid = { aa: VECTOR_ACCOUNT, email: null, outcome: { kind: "code_token_invalid" } };
    expect(readNotificationEmailCodeVerifyReply(tokenInvalid)).toEqual(tokenInvalid);
  });

  it.each([
    ["a non-object body", null],
    ["an account that is not an address", { aa: "0x1234", email: EMAIL, outcome: { kind: "already_verified" } }],
    ["an outcome the wire does not define", { aa: VECTOR_ACCOUNT, email: EMAIL, outcome: { kind: "sent" } }],
    [
      "an issued code with no canonical email",
      { aa: VECTOR_ACCOUNT, email: null, outcome: { kind: "code_issued", code_token: CODE_TOKEN, delivery: "sent" } },
    ],
    [
      "an invalid email that claims a canonical email",
      { aa: VECTOR_ACCOUNT, email: EMAIL, outcome: { kind: "invalid_email" } },
    ],
    [
      "an uppercase code token",
      {
        aa: VECTOR_ACCOUNT,
        email: EMAIL,
        outcome: { kind: "code_issued", code_token: CODE_TOKEN.toUpperCase(), delivery: "sent" },
      },
    ],
    [
      "a short code token",
      { aa: VECTOR_ACCOUNT, email: EMAIL, outcome: { kind: "code_issued", code_token: "0x1212", delivery: "sent" } },
    ],
    [
      "an unknown delivery",
      {
        aa: VECTOR_ACCOUNT,
        email: EMAIL,
        outcome: { kind: "code_issued", code_token: CODE_TOKEN, delivery: "queued" },
      },
    ],
    ["a negative retry delay", { aa: VECTOR_ACCOUNT, email: EMAIL, outcome: { kind: "retry_after", seconds: -1 } }],
    ["a fractional retry delay", { aa: VECTOR_ACCOUNT, email: EMAIL, outcome: { kind: "retry_after", seconds: 1.5 } }],
  ])("refuses a request reply with %s", (_, reply) => {
    expect(() => readNotificationEmailCodeRequestReply(reply)).toThrow();
  });

  it.each([
    ["a non-object outcome", { aa: VECTOR_ACCOUNT, email: EMAIL, outcome: "verified" }],
    ["an outcome the wire does not define", { aa: VECTOR_ACCOUNT, email: EMAIL, outcome: { kind: "code_issued" } }],
    ["a verification with no canonical email", { aa: VECTOR_ACCOUNT, email: null, outcome: { kind: "verified" } }],
    [
      "an invalid token that claims an email",
      { aa: VECTOR_ACCOUNT, email: EMAIL, outcome: { kind: "code_token_invalid" } },
    ],
    [
      "a negative attempt count",
      { aa: VECTOR_ACCOUNT, email: EMAIL, outcome: { kind: "wrong_code", attempts_left: -1 } },
    ],
    [
      "a string attempt count",
      { aa: VECTOR_ACCOUNT, email: EMAIL, outcome: { kind: "wrong_code", attempts_left: "2" } },
    ],
  ])("refuses a verify reply with %s", (_, reply) => {
    expect(() => readNotificationEmailCodeVerifyReply(reply)).toThrow();
  });
});

/** Builds a notification-email client harness with captured requests and signed messages.
 * Each request opens under its route's tag and receives that route's sealed reply. */
async function clientAnswering(replies: Record<NotificationEmailRoute, unknown>) {
  const keyPair = await suite.kem.generateKeyPair();
  const enginePublicKey = new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey));
  const signedMessages: string[] = [];
  const openedRequests: unknown[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { sealed: SealedEnvelope };
    const route = (["request_code", "verify_code"] as const).find((candidate) =>
      url.endsWith(`/notification_email/${candidate}`),
    );
    if (route === undefined) throw new Error(`unrouted fetch ${url}`);
    const exchange = await openRequestAndSealJsonReply(
      keyPair.privateKey,
      body.sealed,
      notificationEmailSealInfo(route, "anvil", AA),
      replies[route],
    );
    openedRequests.push(exchange.request);
    return jsonResponse(exchange.response);
  });
  const client = createAnafiClient({
    backendUrl: "http://backend",
    chainId: 31337,
    network: "anvil",
    siweDomain: "app.anafi.xyz",
    addresses: {
      anafiRegistry: VECTOR_ACCOUNT,
      dslRegistry: VECTOR_ACCOUNT,
    },
    delegationAdapters: { safe: ADAPTER },
    native: "ETH",
    erc20s: [],
    publicClient: makeStubPublicClientWithEngineKey(bytesToHex(enginePublicKey) as Hex),
    walletClient: {
      signTypedData: vi.fn(),
      signMessage: vi.fn(async ({ message }: { account: Hex; message: string }) => {
        signedMessages.push(message);
        return SIGNATURE;
      }),
      sendTransaction: vi.fn(),
    },
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  return { client, fetchImpl, signedMessages, openedRequests };
}

describe("notification-email client methods", () => {
  it("signs, seals and opens request-code and verify-code replies", async () => {
    const { client, fetchImpl, signedMessages, openedRequests } = await clientAnswering({
      request_code: {
        aa: AA,
        email: "alice@example.test",
        outcome: { kind: "code_issued", code_token: CODE_TOKEN, delivery: "sent" },
      },
      verify_code: { aa: AA, email: "alice@example.test", outcome: { kind: "verified" } },
    });

    await expect(
      client.requestNotificationEmailCode({ aa: AA, adapter: ADAPTER, email: " Alice@Example.Test ", eoa: EOA }),
    ).resolves.toEqual({
      aa: AA,
      email: "alice@example.test",
      outcome: { kind: "code_issued", code_token: CODE_TOKEN, delivery: "sent" },
    });
    await expect(
      client.verifyNotificationEmailCode({ aa: AA, codeToken: CODE_TOKEN, code: "004201" }),
    ).resolves.toEqual({
      aa: AA,
      email: "alice@example.test",
      outcome: { kind: "verified" },
    });

    expect(signedMessages).toHaveLength(1);
    expect(signedMessages[0]).toContain(
      `Verify alice@example.test to receive notifications from wallet ${AA.toLowerCase()}.`,
    );
    expect(signedMessages[0]).toContain(
      `\nResources:\n- ${notificationEmailCodeResourceUri(AA, "alice@example.test")}`,
    );
    expect(openedRequests).toEqual([
      { adapter: ADAPTER, email: " Alice@Example.Test ", siwe_message: signedMessages[0], signature: SIGNATURE },
      { code_token: CODE_TOKEN, code: "004201" },
    ]);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `http://backend/api/wallets/${AA}/notification_email/request_code`,
      `http://backend/api/wallets/${AA}/notification_email/verify_code`,
    ]);
  });

  it("refuses a well-formed reply that names another wallet on either route", async () => {
    const { client, openedRequests } = await clientAnswering({
      request_code: { aa: VECTOR_ACCOUNT, email: "alice@example.test", outcome: { kind: "already_verified" } },
      verify_code: { aa: VECTOR_ACCOUNT, email: "alice@example.test", outcome: { kind: "verified" } },
    });

    await expect(
      client.requestNotificationEmailCode({ aa: AA, adapter: ADAPTER, email: "alice@example.test", eoa: EOA }),
    ).rejects.toThrow();
    await expect(
      client.verifyNotificationEmailCode({ aa: AA, codeToken: CODE_TOKEN, code: "004201" }),
    ).rejects.toThrow();
    // Both requests reached the engine stand-in, so the refusal is the client's own reply check.
    expect(openedRequests).toHaveLength(2);
  });
});
