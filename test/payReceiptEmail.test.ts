import { describe, expect, it, vi } from "vitest";
import { BackendRequestError } from "../src/backendErrors";
import { type AnafiClient, type AnafiPublicClient, createAnafiClient } from "../src/client";
import {
  type PayReceiptEmailOutcome,
  type PayReceiptEmailParams,
  payReceiptEmailRequestBody,
  readPayReceiptEmailReply,
} from "../src/payReceiptEmail";
import type { Hex } from "../src/types";

const REGISTRY = "0x1111111111111111111111111111111111111111" as Hex;

const PARAMS: PayReceiptEmailParams = {
  email: " Payer@Example.Test ",
  txHash: `0x${"ab".repeat(32)}`,
  payer: "0x1111111111111111111111111111111111111111",
  payee: "0x2222222222222222222222222222222222222222",
  token: "0x3333333333333333333333333333333333333333",
  amount: 12_500_000n,
  mode: "monthly",
};

/** The request body of `PARAMS`, copied from the Rust unit test that freezes the backend's pay receipt request. */
const PARAMS_WIRE_BODY = {
  email: " Payer@Example.Test ",
  txHash: `0x${"ab".repeat(32)}`,
  payer: "0x1111111111111111111111111111111111111111",
  payee: "0x2222222222222222222222222222222222222222",
  token: "0x3333333333333333333333333333333333333333",
  amountRaw: "12500000",
  mode: "monthly",
};

/** A client on Anvil whose backend is `fetchImpl` and whose chain reads all fail. */
function clientOverBackend(fetchImpl: typeof fetch): AnafiClient {
  const publicClient: AnafiPublicClient = {
    readContract: vi.fn(async ({ functionName }) => {
      throw new Error(`unexpected read ${functionName}`);
    }),
    getCode: vi.fn(),
    getBlockNumber: vi.fn(),
    waitForTransactionReceipt: vi.fn(),
    getBalance: vi.fn(),
  };
  return createAnafiClient({
    backendUrl: "http://backend",
    chainId: 31337,
    network: "anvil",
    addresses: { anafiRegistry: REGISTRY, dslRegistry: REGISTRY },
    delegationAdapters: {},
    native: "ETH",
    erc20s: [],
    publicClient,
    walletClient: { signTypedData: vi.fn(), signMessage: vi.fn(), sendTransaction: vi.fn() },
    fetchImpl,
  });
}

describe("pay receipt wire contract", () => {
  it("builds the camel-case body that the Rust request reads", () => {
    expect(payReceiptEmailRequestBody(PARAMS)).toEqual(PARAMS_WIRE_BODY);
  });

  it("refuses an amount of 0 and an unknown mode before any request", () => {
    expect(() => payReceiptEmailRequestBody({ ...PARAMS, amount: 0n })).toThrow();
    expect(() => payReceiptEmailRequestBody({ ...PARAMS, mode: "weekly" as never })).toThrow();
  });

  it("reads each outcome kind that Rust's serde derive emits", () => {
    const outcomes: PayReceiptEmailOutcome[] = [
      { kind: "sent" },
      { kind: "already_requested" },
      { kind: "invalid_email" },
      { kind: "token_not_accepted" },
      { kind: "payment_not_found" },
      { kind: "payment_too_old" },
      { kind: "monthly_setup_not_found" },
      { kind: "retry_after", seconds: 42 },
      { kind: "mail_not_configured" },
      { kind: "not_sent" },
    ];
    for (const outcome of outcomes) {
      expect(readPayReceiptEmailReply({ outcome })).toEqual(outcome);
    }
  });

  it.each([
    ["a non-object body", null],
    ["an unknown outcome", { outcome: { kind: "queued" } }],
    ["a negative retry delay", { outcome: { kind: "retry_after", seconds: -1 } }],
    ["a fractional retry delay", { outcome: { kind: "retry_after", seconds: 1.5 } }],
  ])("refuses a reply with %s", (_, reply) => {
    expect(() => readPayReceiptEmailReply(reply)).toThrow();
  });
});

describe("sendPayReceiptEmail", () => {
  it("posts the plain JSON body once and reads the outcome", async () => {
    const fetchImpl = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ outcome: { kind: "retry_after", seconds: 60 } }), { status: 200 }),
    );
    const client = clientOverBackend(fetchImpl as unknown as typeof fetch);

    await expect(client.sendPayReceiptEmail(PARAMS)).resolves.toEqual({ kind: "retry_after", seconds: 60 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("http://backend/api/pay/receipt_email");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual(PARAMS_WIRE_BODY);
  });

  it("rejects a reply that it cannot read, and does not retry", async () => {
    for (const response of [
      () => new Response("not json", { status: 200 }),
      () => new Response(JSON.stringify({ outcome: { kind: "queued" } }), { status: 200 }),
    ]) {
      const fetchImpl = vi.fn(async () => response());
      const client = clientOverBackend(fetchImpl as unknown as typeof fetch);
      await expect(client.sendPayReceiptEmail(PARAMS)).rejects.toThrow();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it("rejects a status that is not a success with the backend error", async () => {
    const fetchImpl = vi.fn(async () => new Response("failed to read the payment from the chain", { status: 502 }));
    const client = clientOverBackend(fetchImpl as unknown as typeof fetch);
    await expect(client.sendPayReceiptEmail(PARAMS)).rejects.toBeInstanceOf(BackendRequestError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
