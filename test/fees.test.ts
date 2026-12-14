import { describe, expect, it, vi } from "vitest";
import { BackendRequestError } from "../src/backendErrors";
import {
  type FeeGasDeposit,
  type FeeGasTerms,
  fetchFeeTerms,
  fetchTestingRoutesEnabled,
  fetchWalletSponsorship,
  setTestingSponsorship,
  tokenAmountOfWei,
  transferCostBoundWei,
  transferDepositWei,
} from "../src/fees";
import type { Hex } from "../src/types";

const BACKEND = "https://api.example";
const AA: Hex = "0x1111111111111111111111111111111111111111";
const TREASURY: Hex = "0x2222222222222222222222222222222222222222";
const USDC: Hex = "0x3333333333333333333333333333333333333333";
const SOL: Hex = "0x4444444444444444444444444444444444444444";
const USDC_FLOOR = { token: "USDC", tokenAddress: USDC, amountRaw: "200000" };
const FEES_ON = {
  feesOn: true,
  treasury: TREASURY,
  bps: 20,
  floorUsdCents: 20,
  floors: [USDC_FLOOR],
  feeTokens: ["ETH", "USDC"],
  observedAt: 1_700_000_000,
};
const GAS_WIRE = {
  transferCostBoundBaseWei: "210000000000000",
  transferCostBoundPerLegWei: "50000000000000",
  swapCostBoundWei: "900000000000000",
  maxSendBatchRecipients: 32,
  rates: [
    { token: "ETH", tokenAddress: "0x0000000000000000000000000000000000000000", tokenUnitsPerNativeCoin: "0" },
    { token: "USDC", tokenAddress: USDC, tokenUnitsPerNativeCoin: "1700000000" },
  ],
};
/** The `deposit` object of the gas terms as the backend sends it: 1 gwei, a 1-payee send at 306,000 gas, a 6.2 gwei price limit. */
const DEPOSIT_WIRE = {
  transferDepositBaseWei: "220000000000000",
  transferDepositPerLegWei: "43000000000000",
  swapDepositWei: "850000000000000",
  depositGasPriceWei: "1000000000",
  maxGasPriceWei: "6200000000",
};

function answering(body: unknown, status = 200) {
  return vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );
}

describe("fetchFeeTerms", () => {
  it("maps an old response with no gas object to gas null", async () => {
    const fetchImpl = answering(FEES_ON);
    await expect(fetchFeeTerms(BACKEND, fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      ...FEES_ON,
      gas: null,
    });
    expect(fetchImpl).toHaveBeenCalledWith(`${BACKEND}/api/fees`, { method: "GET", signal: expect.any(AbortSignal) });
  });

  it("strictly parses the complete gas object", async () => {
    await expect(
      fetchFeeTerms(BACKEND, answering({ ...FEES_ON, gas: GAS_WIRE }) as unknown as typeof fetch),
    ).resolves.toEqual({
      ...FEES_ON,
      gas: {
        transferCostBoundBaseWei: 210000000000000n,
        transferCostBoundPerLegWei: 50000000000000n,
        swapCostBoundWei: 900000000000000n,
        maxSendBatchRecipients: 32,
        rates: [
          { token: "ETH", tokenAddress: "0x0000000000000000000000000000000000000000", tokenUnitsPerNativeCoin: 0n },
          { token: "USDC", tokenAddress: USDC, tokenUnitsPerNativeCoin: 1700000000n },
        ],
        deposit: null,
      },
    });
  });

  it("parses gas with a deposit", async () => {
    const terms = await fetchFeeTerms(
      BACKEND,
      answering({ ...FEES_ON, gas: { ...GAS_WIRE, deposit: DEPOSIT_WIRE } }) as unknown as typeof fetch,
    );
    expect(terms.gas?.deposit).toEqual({
      transferDepositBaseWei: 220000000000000n,
      transferDepositPerLegWei: 43000000000000n,
      swapDepositWei: 850000000000000n,
      depositGasPriceWei: 1000000000n,
      maxGasPriceWei: 6200000000n,
    });
  });

  it("parses a deposit without a price limit, from an engine that does not give it, as maxGasPriceWei null", async () => {
    const { maxGasPriceWei: _omitted, ...depositWithoutLimit } = DEPOSIT_WIRE;
    const terms = await fetchFeeTerms(
      BACKEND,
      answering({ ...FEES_ON, gas: { ...GAS_WIRE, deposit: depositWithoutLimit } }) as unknown as typeof fetch,
    );
    expect(terms.gas?.deposit?.maxGasPriceWei).toBeNull();
    expect(terms.gas?.deposit?.depositGasPriceWei).toBe(1000000000n);
  });

  it("parses gas without a deposit as null", async () => {
    const terms = await fetchFeeTerms(BACKEND, answering({ ...FEES_ON, gas: GAS_WIRE }) as unknown as typeof fetch);
    expect(terms.gas?.deposit).toBeNull();
  });

  it.each([
    null,
    {},
    { ...DEPOSIT_WIRE, transferDepositBaseWei: 220000000000000 },
    { ...DEPOSIT_WIRE, transferDepositPerLegWei: "-1" },
    { ...DEPOSIT_WIRE, swapDepositWei: "8.5" },
    { ...DEPOSIT_WIRE, depositGasPriceWei: undefined },
    { ...DEPOSIT_WIRE, maxGasPriceWei: null },
    { ...DEPOSIT_WIRE, maxGasPriceWei: "6.2" },
  ])("refuses a malformed deposit", async (deposit) => {
    await expect(
      fetchFeeTerms(BACKEND, answering({ ...FEES_ON, gas: { ...GAS_WIRE, deposit } }) as unknown as typeof fetch),
    ).rejects.toThrow(/fee terms gas.deposit/);
  });

  it.each([
    null,
    { ...GAS_WIRE, transferCostBoundBaseWei: 1 },
    { ...GAS_WIRE, transferCostBoundPerLegWei: "1.5" },
    { ...GAS_WIRE, swapCostBoundWei: "" },
    { ...GAS_WIRE, maxSendBatchRecipients: -1 },
    { ...GAS_WIRE, rates: [{ token: "DOGE", tokenAddress: USDC, tokenUnitsPerNativeCoin: "1" }] },
    { ...GAS_WIRE, rates: [{ token: "USDC", tokenAddress: "bad", tokenUnitsPerNativeCoin: "1" }] },
    { ...GAS_WIRE, rates: [{ token: "USDC", tokenAddress: USDC, tokenUnitsPerNativeCoin: 1 }] },
    {
      ...GAS_WIRE,
      rates: [
        { token: "USDC", tokenAddress: USDC, tokenUnitsPerNativeCoin: "1" },
        { token: "USDC", tokenAddress: USDC, tokenUnitsPerNativeCoin: "2" },
      ],
    },
  ])("refuses a malformed gas object", async (gas) => {
    await expect(fetchFeeTerms(BACKEND, answering({ ...FEES_ON, gas }) as unknown as typeof fetch)).rejects.toThrow(
      /fee terms gas/,
    );
  });

  it("computes a transfer bound and a transfer deposit, and rounds the token amount up", () => {
    const deposit: FeeGasDeposit = {
      transferDepositBaseWei: 40n,
      transferDepositPerLegWei: 10n,
      swapDepositWei: 90n,
      depositGasPriceWei: 1n,
      maxGasPriceWei: 2n,
    };
    const gas: FeeGasTerms = {
      transferCostBoundBaseWei: 100n,
      transferCostBoundPerLegWei: 25n,
      swapCostBoundWei: 400n,
      maxSendBatchRecipients: 32,
      rates: [],
      deposit,
    };
    expect(transferCostBoundWei(gas, 3)).toBe(175n);
    expect(transferDepositWei(deposit, 3)).toBe(70n);
    expect(tokenAmountOfWei(1n, 1n)).toBe(1n);
    expect(tokenAmountOfWei(10n ** 18n, 1_700_000_000n)).toBe(1_700_000_000n);
  });

  it("drops a floor in a token no form names, and keeps no term while fees are off", async () => {
    const withSol = { ...FEES_ON, floors: [{ token: "SOL", tokenAddress: SOL, amountRaw: "200000" }, USDC_FLOOR] };
    await expect(fetchFeeTerms(BACKEND, answering(withSol) as unknown as typeof fetch)).resolves.toEqual({
      ...FEES_ON,
      gas: null,
    });
    const feesOff = {
      ...FEES_ON,
      feesOn: false,
      treasury: null,
      bps: null,
      floorUsdCents: null,
      floors: [],
      observedAt: null,
    };
    await expect(fetchFeeTerms(BACKEND, answering(feesOff) as unknown as typeof fetch)).resolves.toEqual({
      ...feesOff,
      gas: null,
    });
  });

  it("reads the new fee fields", async () => {
    await expect(fetchFeeTerms(BACKEND, answering(FEES_ON) as unknown as typeof fetch)).resolves.toEqual({
      ...FEES_ON,
      gas: null,
    });
    const off = {
      ...FEES_ON,
      feesOn: false,
      treasury: null,
      bps: null,
      floorUsdCents: null,
      floors: [],
      observedAt: null,
    };
    await expect(fetchFeeTerms(BACKEND, answering(off) as unknown as typeof fetch)).resolves.toEqual({
      ...off,
      gas: null,
    });
  });

  it.each([
    { ...FEES_ON, feeTokens: ["USDC", "SOL"] },
    { ...FEES_ON, feeTokens: ["USDC", "USDC"] },
    { ...FEES_ON, feeTokens: undefined },
    { ...FEES_ON, observedAt: -1 },
    { ...FEES_ON, observedAt: "1700000000" },
    { ...FEES_ON, observedAt: undefined },
  ])("refuses bad fee fields", async (body) => {
    await expect(fetchFeeTerms(BACKEND, answering(body) as unknown as typeof fetch)).rejects.toThrow(/fee terms/);
  });

  it("refuses terms that a surface cannot decide with", async () => {
    const refused = [
      { ...FEES_ON, floors: [{ ...USDC_FLOOR, amountRaw: "1.5" }] },
      { ...FEES_ON, floors: [{ ...USDC_FLOOR, amountRaw: 200000 }] },
      { ...FEES_ON, bps: null },
      { ...FEES_ON, bps: 10_001 },
      { ...FEES_ON, treasury: "not an address" },
      { ...FEES_ON, feesOn: "true" },
    ];
    for (const body of refused) {
      await expect(
        fetchFeeTerms(BACKEND, answering(body) as unknown as typeof fetch),
        JSON.stringify(body),
      ).rejects.toThrow(/fee terms/);
    }
  });

  it("reports a failed answer with its status, and no answer with none", async () => {
    const failed = await fetchFeeTerms(
      BACKEND,
      answering({ error: "engine unavailable" }, 503) as unknown as typeof fetch,
    ).catch((caught: unknown) => caught);
    expect(failed).toBeInstanceOf(BackendRequestError);
    expect((failed as BackendRequestError).status).toBe(503);
    const unanswered = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const lost = await fetchFeeTerms(BACKEND, unanswered as unknown as typeof fetch).catch((caught: unknown) => caught);
    expect(lost).toBeInstanceOf(BackendRequestError);
    expect((lost as BackendRequestError).status).toBeNull();
    expect((lost as Error).cause).toBeInstanceOf(TypeError);
  });
});

describe("fetchWalletSponsorship", () => {
  it("reads GET /api/wallets/:aa/sponsorship", async () => {
    const fetchImpl = answering({ feesOn: true, sponsored: false });
    await expect(fetchWalletSponsorship(BACKEND, AA, fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      feesOn: true,
      sponsored: false,
    });
    expect(fetchImpl).toHaveBeenCalledWith(`${BACKEND}/api/wallets/${AA}/sponsorship`, {
      method: "GET",
      signal: expect.any(AbortSignal),
    });
  });

  it("refuses a reply without both booleans", async () => {
    await expect(
      fetchWalletSponsorship(BACKEND, AA, answering({ feesOn: true }) as unknown as typeof fetch),
    ).rejects.toThrow(/wallet sponsorship/);
  });
});

describe("setTestingSponsorship", () => {
  it("posts the switch to the testing route and reads the sponsorship it answers", async () => {
    const fetchImpl = answering({ feesOn: false, sponsored: true });
    await expect(setTestingSponsorship(BACKEND, AA, true, fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      feesOn: false,
      sponsored: true,
    });
    expect(fetchImpl).toHaveBeenCalledWith(`${BACKEND}/api/testing/wallets/${AA}/sponsorship`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sponsored: true }),
      signal: expect.any(AbortSignal),
    });
  });

  it("refuses a reply without both booleans, and reports a refused write with its status", async () => {
    await expect(
      setTestingSponsorship(BACKEND, AA, false, answering({ sponsored: false }) as unknown as typeof fetch),
    ).rejects.toThrow(/wallet sponsorship/);
    const refused = await setTestingSponsorship(
      BACKEND,
      AA,
      false,
      answering("not found", 404) as unknown as typeof fetch,
    ).catch((caught: unknown) => caught);
    expect(refused).toBeInstanceOf(BackendRequestError);
    expect((refused as BackendRequestError).status).toBe(404);
  });
});

describe("fetchTestingRoutesEnabled", () => {
  it("reads GET /api/testing/enabled, and an older backend's 404 as routes that are off", async () => {
    const fetchImpl = answering({ enabled: true });
    await expect(fetchTestingRoutesEnabled(BACKEND, fetchImpl as unknown as typeof fetch)).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith(`${BACKEND}/api/testing/enabled`, {
      method: "GET",
      signal: expect.any(AbortSignal),
    });
    await expect(
      fetchTestingRoutesEnabled(BACKEND, answering({ enabled: false }) as unknown as typeof fetch),
    ).resolves.toBe(false);
    await expect(
      fetchTestingRoutesEnabled(BACKEND, answering("not found", 404) as unknown as typeof fetch),
    ).resolves.toBe(false);
  });

  it("refuses an answer without a boolean enabled, and reports any other failure", async () => {
    for (const body of [{}, { enabled: "true" }, { enabled: null }]) {
      await expect(
        fetchTestingRoutesEnabled(BACKEND, answering(body) as unknown as typeof fetch),
        JSON.stringify(body),
      ).rejects.toThrow(/testing routes/);
    }
    const failed = await fetchTestingRoutesEnabled(
      BACKEND,
      answering("engine unavailable", 503) as unknown as typeof fetch,
    ).catch((caught: unknown) => caught);
    expect(failed).toBeInstanceOf(BackendRequestError);
    expect((failed as BackendRequestError).status).toBe(503);
  });
});
