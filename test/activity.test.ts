import { describe, expect, it, vi } from "vitest";
import { getActivity } from "../src/activity";
import type { Hex } from "../src/types";

const BACKEND = "https://api.example";
const AA: Hex = "0x1111111111111111111111111111111111111111";
const USDC: Hex = "0x2222222222222222222222222222222222222222";
const USDC_LEG = { token: "USDC", tokenAddress: USDC, amountRaw: "200000" };
const LANDED_ROW = { redemptionId: `0x${"01".repeat(32)}`, status: "landed", createdAt: 1_700_000_000, failureReason: null };

function answering(body: unknown) {
  return vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

describe("getActivity", () => {
  it("keeps a fee of the wire shape: legs, an empty list, null, or no field", async () => {
    const rows = [
      { ...LANDED_ROW, fee: [USDC_LEG, { token: null, tokenAddress: USDC, amountRaw: "0" }] },
      { ...LANDED_ROW, redemptionId: `0x${"02".repeat(32)}`, fee: [] },
      { ...LANDED_ROW, redemptionId: `0x${"03".repeat(32)}`, status: "failed", fee: null },
      { ...LANDED_ROW, redemptionId: `0x${"04".repeat(32)}` },
    ];
    await expect(getActivity(BACKEND, AA, answering(rows))).resolves.toEqual(rows);
  });

  it("keeps a row whose fee is malformed, with fee null, so a reader never sums it", async () => {
    const malformedFees: unknown[] = [
      [{ ...USDC_LEG, amountRaw: "1.5" }],
      [{ ...USDC_LEG, amountRaw: "" }],
      [{ ...USDC_LEG, amountRaw: 200000 }],
      [{ ...USDC_LEG, tokenAddress: "not an address" }],
      [{ ...USDC_LEG, token: 7 }],
      [USDC_LEG, null],
      { 0: USDC_LEG },
      "200000",
    ];
    for (const fee of malformedFees) {
      await expect(getActivity(BACKEND, AA, answering([{ ...LANDED_ROW, fee }])), JSON.stringify(fee)).resolves.toEqual([{ ...LANDED_ROW, fee: null }]);
    }
  });
});
