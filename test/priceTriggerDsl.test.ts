import { describe, expect, it } from "vitest";
import { normalizeDocument, printRuleDocument } from "../src";
import { isPriceUsdText, parsePriceCrossedTrigger, priceCrossedTriggerMap } from "../src/priceTriggerDsl";
import { PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS, type PriceTrigger } from "../src/types";

const ETH_ABOVE_5000: PriceTrigger = {
  token: "ETH",
  direction: "above",
  priceUsd: "5000",
  holdSeconds: 300,
  cooldownSeconds: PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS,
};

/** The lines of a one-rule document up to its `actions:` line, as the Builder reader hands them over. */
function triggerLinesOf(trigger: PriceTrigger): string[] {
  const text = printRuleDocument("r", {
    trigger: priceCrossedTriggerMap(trigger),
    actions: [{ type: "notify", channel: "email", message: "m" }],
  });
  const lines = text.split("\n");
  return lines.slice(0, lines.indexOf("    actions:"));
}

describe("priceCrossedTriggerMap", () => {
  it("prints the level as a plain number, in the key order of the DSL schema", () => {
    const text = printRuleDocument("r", { trigger: priceCrossedTriggerMap({ ...ETH_ABOVE_5000, priceUsd: "5000.5" }) });
    expect(text).toBe(
      "rules:\n  r:\n    trigger:\n      type: price_crossed\n      token: ETH\n      direction: above\n      price_usd: 5000.5\n      hold_seconds: 300\n      cooldown_seconds: 3153600000\n",
    );
    expect(normalizeDocument(text)).toEqual({ ok: true, text });
  });

  it("prints a level outside the grammar as 0, which the engine refuses, and never throws", () => {
    for (const unfinished of ["", "5000.", "1e3", "-5"]) {
      expect(
        printRuleDocument("r", { trigger: priceCrossedTriggerMap({ ...ETH_ABOVE_5000, priceUsd: unfinished }) }),
      ).toContain("      price_usd: 0\n");
    }
  });

  it("double-quotes a dotted token as the normal layout prints any string", () => {
    expect(triggerLinesOf({ ...ETH_ABOVE_5000, token: "USDC.e" })).toContain('      token: "USDC.e"');
  });
});

describe("parsePriceCrossedTrigger", () => {
  it("round-trips forever and a duration cooldown, each direction, and the extreme levels", () => {
    const triggers: PriceTrigger[] = [
      ETH_ABOVE_5000,
      { ...ETH_ABOVE_5000, direction: "below", priceUsd: "5000.5", holdSeconds: 0, cooldownSeconds: 3600 },
      { ...ETH_ABOVE_5000, priceUsd: "0.0001", cooldownSeconds: 0 },
      { ...ETH_ABOVE_5000, token: "USDC.e", priceUsd: "999999999999.999", holdSeconds: 86400, cooldownSeconds: 604800 },
    ];
    for (const trigger of triggers) expect(parsePriceCrossedTrigger(triggerLinesOf(trigger))).toEqual(trigger);
  });

  it("refuses a hold or cooldown the form does not offer, a quoted level, and every level outside the grammar", () => {
    const lines = triggerLinesOf(ETH_ABOVE_5000);
    const replaced = (from: string, to: string) => lines.map((line) => (line === from ? to : line));
    expect(parsePriceCrossedTrigger(replaced("      hold_seconds: 300", "      hold_seconds: 37"))).toBeNull();
    expect(
      parsePriceCrossedTrigger(replaced("      cooldown_seconds: 3153600000", "      cooldown_seconds: 37")),
    ).toBeNull();
    const levels = ['"5000"', "1e3", "5000.50", "05", "0.00001", "1000000000000", "1234567.123456789", "0"];
    for (const level of levels)
      expect(
        parsePriceCrossedTrigger(replaced("      price_usd: 5000", `      price_usd: ${level}`)),
        level,
      ).toBeNull();
  });

  it("refuses a key out of order, an extra key, an unknown token, and another trigger", () => {
    const lines = triggerLinesOf(ETH_ABOVE_5000);
    const swapped = [...lines];
    [swapped[4], swapped[5]] = [swapped[5], swapped[4]];
    expect(parsePriceCrossedTrigger(swapped)).toBeNull();
    expect(parsePriceCrossedTrigger([...lines, "      edge_only: true"])).toBeNull();
    expect(parsePriceCrossedTrigger(lines.map((l) => l.replace("token: ETH", "token: DOGE")))).toBeNull();
    expect(parsePriceCrossedTrigger(lines.map((l) => l.replace("price_crossed", "incoming_tx")))).toBeNull();
  });
});

describe("isPriceUsdText", () => {
  it("accepts the bounds and 15 significant digits, and refuses just past each", () => {
    for (const accepted of ["0.0001", "999999999999.999", "123456789012.345", "5000", "0.25"])
      expect(isPriceUsdText(accepted), accepted).toBe(true);
    for (const refused of [
      "0.00009999",
      "1000000000000",
      "999999999999.9999",
      "12345678901.2345678",
      "0",
      "",
      ".5",
      "5.",
      "+5",
    ])
      expect(isPriceUsdText(refused), refused).toBe(false);
  });
});
