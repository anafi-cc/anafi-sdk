import { describe, expect, it } from "vitest";
import { ROUTING_TOKENS, TOKEN_DECIMALS } from "../src/types";

describe("ROUTING_TOKENS", () => {
  it("has the complete shared token vocabulary and decimal map", () => {
    const expectedDecimals = {
      DAI: 18,
      USDS: 18,
      RLUSD: 18,
      wstETH: 18,
      weETH: 18,
      cbBTC: 8,
      UNI: 18,
      PAXG: 18,
      EURC: 6,
    } as const;
    for (const [symbol, decimals] of Object.entries(expectedDecimals)) {
      expect(ROUTING_TOKENS, symbol).toContain(symbol);
      expect(TOKEN_DECIMALS, symbol).toHaveProperty(symbol, decimals);
    }
    expect(new Set(ROUTING_TOKENS).size).toBe(ROUTING_TOKENS.length);
    expect(Object.keys(TOKEN_DECIMALS).sort()).toEqual([...ROUTING_TOKENS].sort());
  });
});
