import { describe, expect, it, vi } from "vitest";
import { BackendRequestError } from "../src/backendErrors";
import { fetchFeeTerms, fetchWalletSponsorship } from "../src/fees";
import type { Hex } from "../src/types";

const BACKEND = "https://api.example";
const AA: Hex = "0x1111111111111111111111111111111111111111";
const TREASURY: Hex = "0x2222222222222222222222222222222222222222";
const USDC: Hex = "0x3333333333333333333333333333333333333333";
const EURC: Hex = "0x4444444444444444444444444444444444444444";
const USDC_FLOOR = { token: "USDC", tokenAddress: USDC, amountRaw: "200000" };
const FEES_ON = { feesOn: true, treasury: TREASURY, bps: 20, floorUsdCents: 20, floors: [USDC_FLOOR] };

function answering(body: unknown, status = 200) {
  return vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

describe("fetchFeeTerms", () => {
  it("reads the live terms from GET /api/fees and keeps each raw amount a string", async () => {
    const fetchImpl = answering(FEES_ON);
    await expect(fetchFeeTerms(BACKEND, fetchImpl as unknown as typeof fetch)).resolves.toEqual(FEES_ON);
    expect(fetchImpl).toHaveBeenCalledWith(`${BACKEND}/api/fees`, { method: "GET", signal: expect.any(AbortSignal) });
  });

  it("drops a floor in a token no form names, and keeps no term while fees are off", async () => {
    const withEurc = { ...FEES_ON, floors: [{ token: "EURC", tokenAddress: EURC, amountRaw: "200000" }, USDC_FLOOR] };
    await expect(fetchFeeTerms(BACKEND, answering(withEurc) as unknown as typeof fetch)).resolves.toEqual(FEES_ON);
    const feesOff = { feesOn: false, treasury: null, bps: null, floorUsdCents: null, floors: [] };
    await expect(fetchFeeTerms(BACKEND, answering(feesOff) as unknown as typeof fetch)).resolves.toEqual(feesOff);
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
      await expect(fetchFeeTerms(BACKEND, answering(body) as unknown as typeof fetch), JSON.stringify(body)).rejects.toThrow(/fee terms/);
    }
  });

  it("reports a failed answer with its status, and no answer with none", async () => {
    const failed = await fetchFeeTerms(BACKEND, answering({ error: "engine unavailable" }, 503) as unknown as typeof fetch).catch((caught: unknown) => caught);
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
    await expect(fetchWalletSponsorship(BACKEND, AA, fetchImpl as unknown as typeof fetch)).resolves.toEqual({ feesOn: true, sponsored: false });
    expect(fetchImpl).toHaveBeenCalledWith(`${BACKEND}/api/wallets/${AA}/sponsorship`, { method: "GET", signal: expect.any(AbortSignal) });
  });

  it("refuses a reply without both booleans", async () => {
    await expect(fetchWalletSponsorship(BACKEND, AA, answering({ feesOn: true }) as unknown as typeof fetch)).rejects.toThrow(/wallet sponsorship/);
  });
});
